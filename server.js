// 声音墙 - 零依赖版
// 只用 Node.js 内置模块，无需 npm install
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

// 启动时确保上传目录存在
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// MIME 类型表
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const sendJSON = (res, code, data) => {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
};

// ---------- 极简 multipart/form-data 解析 ----------
// 从请求头取出 boundary
function getBoundary(contentType = '') {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  return m ? (m[1] || m[2]).trim() : null;
}

// 收集请求体为 Buffer（带大小上限，防止内存爆掉）
function collectBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(new Error('文件过大（上限 50MB）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 按 boundary 切出文件部分，直接写盘
function saveUpload(buf, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = buf.indexOf(delim);
  while (start !== -1) {
    let next = buf.indexOf(delim, start + delim.length);
    if (next === -1) break;
    parts.push(buf.slice(start + delim.length, next));
    start = next;
  }

  const saved = [];
  for (const part of parts) {
    // 每段结构：\r\nHeaders\r\n\r\n内容\r\n
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd).toString('utf8');
    // 去掉结尾的 \r\n
    let content = part.slice(headerEnd + 4);
    if (content.length >= 2 && content[content.length - 2] === 0x0d) {
      content = content.slice(0, content.length - 2);
    }
    const nameMatch = /name="([^"]*)"/i.exec(headers);
    const fileMatch = /filename="([^"]*)"/i.exec(headers);
    if (!fileMatch || !fileMatch[1]) continue; // 只处理文件字段

    // 安全文件名：只保留基础名 + 时间戳，杜绝路径穿越
    const ext = path.extname(fileMatch[1]).toLowerCase() || '.webm';
    const safeExt = /^[.\w]{1,10}$/.test(ext) ? ext : '.webm';
    const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), content);
    saved.push({ filename, field: nameMatch ? nameMatch[1] : null, size: content.length });
  }
  return saved;
}

// ---------- 静态文件 + 音频 Range 支持 ----------
function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  if (stat.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    // 关键修复：目录的 stat.size 在 Windows 上为 0，切换到 index.html 后
    // 必须重新 stat，否则 Content-Length 会是 0，浏览器会显示空白页
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';

  // 支持 Range 请求：音频进度条可拖动、可快进
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      const total = stat.size;
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (end >= total) end = total - 1;
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1
      });
      const stream = fs.createReadStream(filePath, { start, end });
      res.on('close', () => stream.destroy());
      return stream.pipe(res);
    }
  }

  // 👇 加这一行：打印实际读取的文件路径和大小
  console.log(`→ [200] 读取文件: ${filePath} (${stat.size} 字节)`);

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes'
  });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- 主服务 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    // 上传录音
    if (req.method === 'POST' && pathname === '/api/upload') {
      const boundary = getBoundary(req.headers['content-type']);
      if (!boundary) return sendJSON(res, 400, { error: '缺少 boundary' });
      const buf = await collectBody(req);
      const saved = saveUpload(buf, boundary);
      if (!saved.length) return sendJSON(res, 400, { error: '未找到音频文件' });
      console.log(`🎙️  新录音：${saved[0].filename} (${(saved[0].size / 1024).toFixed(1)} KB)`);
      return sendJSON(res, 200, { ok: true, file: saved[0].filename });
    }

    // 录音列表
    if (req.method === 'GET' && pathname === '/api/audios') {
      const files = fs.readdirSync(UPLOAD_DIR)
        .filter(f => /\.(webm|wav|mp3|ogg|m4a)$/i.test(f))
        .map(f => {
          const s = fs.statSync(path.join(UPLOAD_DIR, f));
          return { filename: f, size: s.size, mtime: s.mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime); // 最新的排前面
      return sendJSON(res, 200, files);
    }

    // 随机获取一条录音（用户完成录音后调用）
    if (req.method === 'GET' && pathname === '/api/random') {
      const files = fs.readdirSync(UPLOAD_DIR)
        .filter(f => /\.(webm|wav|mp3|ogg|m4a)$/i.test(f));
      if (!files.length) return sendJSON(res, 200, null);
      const pick = files[Math.floor(Math.random() * files.length)];
      const s = fs.statSync(path.join(UPLOAD_DIR, pick));
      return sendJSON(res, 200, { filename: pick, size: s.size, mtime: s.mtimeMs });
    }

    // 删除录音（可选功能）
    if (req.method === 'DELETE' && pathname.startsWith('/api/audios/')) {
      const name = path.basename(pathname.slice(12)); // 防路径穿越
      const target = path.join(UPLOAD_DIR, name);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      return sendJSON(res, 200, { ok: true });
    }

    // 播放音频文件
    if (pathname.startsWith('/uploads/')) {
      const name = path.basename(pathname); // 只取文件名，杜绝 ../ 穿越
      return serveFile(req, res, path.join(UPLOAD_DIR, name));
    }

    // 前端页面与静态资源
    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    return serveFile(req, res, path.join(PUBLIC_DIR, safePath === '/' ? 'index.html' : safePath));

  } catch (err) {
    console.error('❌', err.message);
    return sendJSON(res, 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  // 打印局域网地址，方便其他设备访问
  const nets = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
    }
  }
  console.log('\n🎧 声音墙已启动');
  console.log(`   本机访问：http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`   局域网访问：http://${ip}:${PORT}`));
  console.log(`   录音存放：${UPLOAD_DIR}\n`);
});