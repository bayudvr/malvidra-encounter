export function safeSheetUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href.length > 2048) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function externalSheetProvider(url: string): string | null {
  const hostname = new URL(url).hostname.replace(/\.$/, "");
  if (hostname === "ddb.ac" || hostname === "dndbeyond.com" || hostname.endsWith(".dndbeyond.com")) {
    return "D&D Beyond";
  }
  if (hostname === "dicecloud.com" || hostname.endsWith(".dicecloud.com")) {
    return "DiceCloud";
  }
  return null;
}

export function providerPreviewDocument(value: string): string | null {
  const url = safeSheetUrl(value);
  if (!url || new URL(url).port) return null;
  const provider = externalSheetProvider(url);
  const frameSources = provider === "D&D Beyond"
    ? "https://ddb.ac https://dndbeyond.com https://*.dndbeyond.com"
    : provider === "DiceCloud" ? "https://dicecloud.com https://*.dicecloud.com" : null;
  if (!frameSources) return null;

  const escapedUrl = url.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  // Keep the provider's origin for its own browser storage. Restrict the child
  // frame to provider hosts so it cannot navigate to the app's origin.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${frameSources}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Character sheet preview</title>
  <style>html,body,iframe{width:100%;height:100%;margin:0;border:0} iframe{display:block}</style>
</head>
<body>
  <iframe title="Provider character sheet" src="${escapedUrl}" sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer"></iframe>
</body>
</html>`;
}
