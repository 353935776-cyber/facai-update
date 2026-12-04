'use strict';
/* 通过 GitHub REST API（Git Data）上传热更目录，绕开 git push 的代理隧道 / 认证问题。
   流程：读当前 ref → 逐文件建 blob → 建 tree → 建 commit → 原子更新 ref。
   中途任何一步失败都不会改动仓库（只有最后 PATCH 生效），可安全重跑。
   令牌只从 GITHUB_TOKEN 环境变量或第 1 个参数读取；不落盘（请求体临时文件用完即删）、
   不打印，异常信息也会打码。用法同 upload-hotfix-to-github.cjs。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const OWNER = '353935776-cyber';
const REPO = 'facai-update';
const BRANCH = 'main';
const API = 'https://api.github.com';
const SRC = path.resolve(String(process.argv[3] || 'D:/dist/hotfix'));
const WORK = path.join(os.tmpdir(), 'xinghe-api-upload-' + process.pid);
const token = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.argv[2] || '').trim();
const mask = (s) => String(s || '').split(token).join('***').slice(0, 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(method, p, body) {
  fs.mkdirSync(WORK, { recursive: true });
  const args = ['-sS', '--max-time', '180', '-X', method,
    '-H', 'Authorization: Bearer ' + token,
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28',
    '-H', 'Content-Type: application/json',
    '-w', '\n__XH_HTTP__%{http_code}', API + p];
  let tmp = null;
  if (body !== undefined) {
    tmp = path.join(WORK, 'body-' + Math.random().toString(36).slice(2) + '.json');
    fs.writeFileSync(tmp, JSON.stringify(body));
    args.push('--data-binary', '@' + tmp);
  }
  let out;
  try {
    out = execFileSync('curl', args,
      { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    throw new Error('请求失败 ' + method + ' ' + p + '：' + mask(e.stderr || e.message));
  } finally {
    if (tmp) try { fs.rmSync(tmp, { force: true }); } catch {}
  }
  const i = out.lastIndexOf('\n__XH_HTTP__');
  const code = Number(out.slice(i).replace('\n__XH_HTTP__', '').trim());
  const text = out.slice(0, i);
  let j = null;
  try { j = text ? JSON.parse(text) : {}; } catch { j = { message: text.slice(0, 200) }; }
  if (!(code >= 200 && code < 300)) {
    throw new Error(method + ' ' + p + ' → HTTP ' + code + '：' + mask(j.message || JSON.stringify(j).slice(0, 200)));
  }
  return j;
}

(async () => {
  if (!token || token.length < 20) {
    console.error('缺少令牌：设置 GITHUB_TOKEN 或作为第一个参数传入。');
    process.exit(2);
  }
  const manifestPath = path.join(SRC, 'latest.json');
  if (!fs.existsSync(manifestPath)) { console.error('找不到清单：' + manifestPath); process.exit(2); }
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  /* 上传前先验本地文件与清单 sha256 完全一致 */
  for (const f of m.files) {
    const b = fs.readFileSync(path.join(SRC, 'files', f.path));
    const h = crypto.createHash('sha256').update(b).digest('hex');
    if (h !== f.sha256) throw new Error('本地文件与清单不符：' + f.path);
  }
  const items = [
    ...m.files.map((f) => ({ rel: 'xinghe-hotfix/files/' + f.path, local: path.join(SRC, 'files', f.path) })),
    { rel: 'xinghe-hotfix/latest.json', local: manifestPath },
  ];
  console.log('准备上传：版本 ' + m.version + '，' + items.length + ' 个文件（' + m.files.length + ' 个条目 + 清单）');

  try {
    const ref = api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`);
    const base = api('GET', `/repos/${OWNER}/${REPO}/git/commits/${ref.object.sha}`);
    console.log('基线 commit ' + ref.object.sha.slice(0, 12));

    const tree = [];
    for (let i = 0; i < items.length; i++) {
      const buf = fs.readFileSync(items[i].local);
      const blob = api('POST', `/repos/${OWNER}/${REPO}/git/blobs`,
        { content: buf.toString('base64'), encoding: 'base64' });
      tree.push({ path: items[i].rel, mode: '100644', type: 'blob', sha: blob.sha });
      if ((i + 1) % 20 === 0 || i + 1 === items.length) console.log('  已建 blob ' + (i + 1) + '/' + items.length);
      await sleep(60); /* 轻微节流，避免触发次级限流 */
    }

    const newTree = api('POST', `/repos/${OWNER}/${REPO}/git/trees`,
      { base_tree: base.tree.sha, tree });
    const commit = api('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
      message: `hotfix ${m.version}: ${m.notes || 'update'}`,
      tree: newTree.sha, parents: [ref.object.sha],
    });
    api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
    console.log('推送完成：commit ' + commit.sha.slice(0, 12));

    /* 从仓库读回清单复核 */
    const back = api('GET', `/repos/${OWNER}/${REPO}/contents/xinghe-hotfix/latest.json?ref=${BRANCH}`);
    const remote = JSON.parse(Buffer.from(back.content, 'base64').toString('utf8'));
    console.log('仓库内清单：version=' + remote.version + '，条目=' + remote.files.length);
    if (remote.version !== m.version) throw new Error('仓库清单版本不一致');
    console.log('\n验证地址（CDN 可能要 1~2 分钟）：');
    console.log(`https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${BRANCH}/xinghe-hotfix/latest.json`);
  } finally {
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error('上传失败：' + mask(e.message)); process.exitCode = 1; });
