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
