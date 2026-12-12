/**
 * The webview page. The CSP lets the bundle load code-split chunks, a
 * highlighting worker and audio parts from the extension, and nothing else.
 * The view id is in the page so the webview's `hello` can name its view.
 */

export interface PageInput {
  /** `webview.cspSource`. */
  cspSource: string;
  scriptUri: string;
  styleUri: string;
  viewId: string;
  /** Fresh per page: 32 hex chars. */
  nonce: string;
}

export function contentSecurityPolicy(cspSource: string, nonce: string): string {
  return [
    `default-src 'none'`,
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data: https:`,
    `media-src ${cspSource} data:`,
    `font-src ${cspSource}`,
    `worker-src ${cspSource} blob:`,
  ].join("; ");
}

const attr = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function webviewHtml(p: PageInput): string {
  if (!/^[0-9a-f]{32,}$/i.test(p.nonce)) throw new Error("nonce must be at least 32 hex characters");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${attr(contentSecurityPolicy(p.cspSource, p.nonce))}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${attr(p.styleUri)}">
<title>Shipwreck</title>
</head>
<body data-view-id="${attr(p.viewId)}">
<div id="root"></div>
<script type="module" nonce="${p.nonce}" src="${attr(p.scriptUri)}"></script>
</body>
</html>`;
}
