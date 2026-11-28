/**
 * keel 控制台前端静态资源加载器。
 *
 * 控制台已重构为 React + TypeScript + Ant Design + Vite SPA（源码位于 `web/`，
 * 构建产物位于 `dist/console-web/`）。本模块只负责：
 *  - 解析编译后的静态资源目录；
 *  - 读取 `index.html` 并注入本次进程随机生成的 `keel-console-token`；
 *  - 安全地提供 `/assets/*` 静态资源与正确的 Content-Type。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'

/**
 * 页面模板里的令牌占位符。服务端每次进程启动随机生成一个令牌，在 `GET /` 时替换进来；
 * 写端点要求请求头 `X-Keel-Console` 与它一致（见 `console.ts` 的 `writeRejection`）。
 */
export const CONSOLE_TOKEN_PLACEHOLDER = '__KEEL_CONSOLE_TOKEN__'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
}

/** 解析 Vite 构建产物目录，兼容 tsx 源码运行与 dist 编译后运行。 */
export function resolveConsoleWebDir(overrideDir?: string): string {
  if (overrideDir !== undefined && overrideDir !== '') {
    return resolve(overrideDir)
  }
  const candidates = [
    resolve(import.meta.dirname, '../../dist/console-web'),
    resolve(import.meta.dirname, '../console-web'),
    resolve(process.cwd(), 'dist/console-web'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) {
      return candidate
    }
  }
  return candidates[0] ?? resolve(process.cwd(), 'dist/console-web')
}

/** 注入令牌到 SPA index.html；若尚未构建前端，返回可诊断的中文提示页。 */
export function renderConsoleIndexHtml(webDir: string, token: string): string {
  const indexPath = join(webDir, 'index.html')
  if (!existsSync(indexPath)) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="keel-console-token" content="${token}" />
<title>Keel 控制台 · 尚未构建前端</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f8fafb; color: #111827; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; }
  .box { max-width: 520px; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px 28px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 14px; color: #4b5563; line-height: 1.6; margin: 8px 0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
</style>
</head>
<body>
  <div class="box">
    <h1>Keel 前端尚未构建</h1>
    <p>当前未找到静态构建产物 <code>dist/console-web/index.html</code>。</p>
    <p>请先运行 <code>pnpm run build:web</code>（或直接使用 <code>pnpm run console</code> 启动）。</p>
  </div>
</body>
</html>`
  }
  const raw = readFileSync(indexPath, 'utf8')
  if (raw.includes(CONSOLE_TOKEN_PLACEHOLDER)) {
    return raw.replaceAll(CONSOLE_TOKEN_PLACEHOLDER, token)
  }
  return raw.replace('</head>', `<meta name="keel-console-token" content="${token}" /></head>`)
}

export interface StaticAssetResult {
  readonly content: Buffer
  readonly contentType: string
}

/** 从 webDir 读取静态资源，严格拦截路径穿越。 */
export function readConsoleAsset(webDir: string, urlPath: string): StaticAssetResult | undefined {
  if (!urlPath.startsWith('/assets/')) return undefined
  const rel = normalize(urlPath.slice(1)).replace(/^(\.\.[/\\])+/, '')
  if (!rel.startsWith('assets/') && !rel.startsWith('assets\\')) return undefined
  const fullPath = resolve(webDir, rel)
  const assetsRoot = resolve(webDir, 'assets')
  if (!fullPath.startsWith(`${assetsRoot}/`) && !fullPath.startsWith(`${assetsRoot}\\`)) {
    return undefined
  }
  if (!existsSync(fullPath)) return undefined
  const st = statSync(fullPath)
  if (!st.isFile()) return undefined
  const ext = extname(fullPath).toLowerCase()
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
  return { content: readFileSync(fullPath), contentType }
}
