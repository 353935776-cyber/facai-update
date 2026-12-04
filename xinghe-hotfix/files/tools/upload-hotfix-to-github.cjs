'use strict';
/* 把热更目录整个推到 GitHub 仓库的 xinghe-hotfix/ 目录。
   需要一枚对该仓库有 Contents: Read & Write 权限的 GitHub 令牌（fine-grained PAT）。
   令牌只从 GITHUB_TOKEN 环境变量或第 1 个参数读取：不写文件、不打印、异常信息里也会打码。
   用法：
     set GITHUB_TOKEN=xxx && node tools/upload-hotfix-to-github.cjs
     或 node tools/upload-hotfix-to-github.cjs <token> [hotfix目录]
   GitHub 集成（WorkBuddy 内置）只有只读权限，无法代写，所以走本地 git。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OWNER = '353935776-cyber';
const REPO = 'facai-update';
const BRANCH = 'main';
const RAW = `https://github.com/${OWNER}/${REPO}.git`;
const CDN = `https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${BRANCH}/xinghe-hotfix/latest.json`;

const token = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.argv[2] || '').trim();
const SRC = path.resolve(String(process.argv[3] || 'D:/dist/hotfix'));
const WORK = path.join(os.tmpdir(), 'xinghe-github-upload-' + process.pid);
const REPO_DIR = path.join(WORK, 'repo');

function mask(s) {
  return String(s || '').split(token).join('***').split(encodeURIComponent(token)).join('***').slice(0, 600);
}
function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    throw new Error('git ' + args[1] + ' 失败：' + mask(e.stderr || e.message));
  }
}
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (/\.(bak|log|part|tmp)$|\.bak-/.test(e.name) || e.name.startsWith('.')) continue;
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

(async () => {
  if (!/^(github_pat_|ghp_|gho_|ghu_|ghs_)/.test(token) && token.length < 20) {
    console.error('缺少令牌。请设置 GITHUB_TOKEN，或把令牌作为第一个参数传入。');
    process.exit(2);
  }
  if (!fs.existsSync(path.join(SRC, 'latest.json'))) {
    console.error('找不到热更清单：' + path.join(SRC, 'latest.json'));
    process.exit(2);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'latest.json'), 'utf8'));
  const version = manifest.version;
  const files = fs.readdirSync(path.join(SRC, 'files'), { recursive: true })
    .filter((f) => fs.statSync(path.join(SRC, 'files', f)).isFile());
  console.log('准备上传：版本 ' + version + '，文件 ' + files.length + ' 个，来源 ' + SRC);

  try {
    fs.rmSync(WORK, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    /* 匿名 clone（仓库是 Public），令牌只在 push 时使用，且不留进 .git/config */
    git(['clone', '--depth', '1', '--branch', BRANCH, RAW, REPO_DIR]);
    /* 热更按 sha256 逐字节校验：绝不能让 git 做 CRLF 转换，否则客户下载后校验必失败 */
    git(['-C', REPO_DIR, 'config', 'core.autocrlf', 'false']);
    git(['-C', REPO_DIR, 'config', 'core.safecrlf', 'false']);
    git(['-C', REPO_DIR, 'config', 'core.quotePath', 'false']);

    const dst = path.join(REPO_DIR, 'xinghe-hotfix');
    fs.rmSync(dst, { recursive: true, force: true });
    copyDir(SRC, dst);
    console.log('已写入 ' + dst);

    git(['-C', REPO_DIR, 'add', '-A']);
    const changed = git(['-C', REPO_DIR, 'status', '--porcelain']).trim();
    if (!changed) {
      console.log('仓库内容已是最新，无需提交。');
    } else {
      git(['-C', REPO_DIR, '-c', 'user.name=hotfix-bot', '-c', 'user.email=hotfix-bot@local',
        'commit', '-m', `hotfix ${version}: ${manifest.notes || 'update'}`]);

      /* 推送前最后一道闸：commit 里的 blob 必须与清单 sha256 完全一致 */
      const { createHash } = require('crypto');
      const bad = [];
      for (const item of manifest.files) {
        let blob;
        try {
          blob = execFileSync('git', ['-C', REPO_DIR, 'show', 'HEAD:xinghe-hotfix/files/' + item.path],
            { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
        } catch { bad.push(item.path + '（缺失）'); continue; }
        const h = createHash('sha256').update(blob).digest('hex');
        if (h !== item.sha256) bad.push(item.path);
      }
      if (bad.length) throw new Error('提交内容与清单 sha256 不符（' + bad.slice(0, 5).join('、') + '），已中止推送');
      console.log('校验通过：' + manifest.files.length + ' 个文件 sha256 与清单逐字节一致');

      /* fine-grained PAT 必须用「GitHub 用户名 : 令牌」；另两种格式留作兜底。
         同时禁用 credential helper，避免 Windows 凭据管理器用缓存的空凭据覆盖 URL 内嵌令牌。 */
      let pushed = false, lastErr = '';
      const creds = [
        OWNER + ':' + encodeURIComponent(token),
        'x-access-token:' + encodeURIComponent(token),
        encodeURIComponent(token),
      ];
      for (const cred of creds) {
        try {
          git(['-C', REPO_DIR, '-c', 'credential.helper=', 'push',
            `https://${cred}@github.com/${OWNER}/${REPO}.git`, BRANCH]);
          pushed = true; break;
        } catch (e) { lastErr = mask(e.message); }
      }
      if (!pushed) throw new Error('推送失败：' + lastErr);
      console.log('推送完成：' + changed.split('\n').length + ' 项变更。');
    }
    console.log('\n等 1~2 分钟后打开下面地址，应看到 "version":"' + version + '"');
    console.log(CDN);
  } finally {
    /* 临时目录里可能残留带令牌的 git 配置，必须删干净 */
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error('上传失败：' + mask(e.message)); process.exitCode = 1; });
