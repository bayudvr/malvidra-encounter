"use client";

import { useContext, useEffect, useState } from "react";

import { imageSources } from "@/lib/encounter-activity";
import { ImageProxyContext } from "@/lib/image-proxy-context";

type Status = "loading" | "loaded" | "failed";

/** Minimal replacement for the `use-image` package. */
export function useImage(url: string | null | undefined) {
  const proxyPath = useContext(ImageProxyContext);
  const [result, setResult] = useState<{
    url: string;
    proxyPath: string;
    image?: HTMLImageElement;
  }>();

  useEffect(() => {
    if (!url) return;
    const original = url;
    const sources = imageSources(original, proxyPath).map((src) => ({ src, cors: true }));
    if (/^(?:https?:)?\/\//i.test(original.trim())) sources.push({ src: original, cors: false });

    let detach = () => {};
    function load(index: number) {
      const attempt = sources[index];
      if (!attempt) {
        setResult({ url: original, proxyPath });
        return;
      }

      const img = new window.Image();
      if (attempt.cors) img.crossOrigin = "anonymous";
      const next = () => {
        detach();
        img.removeAttribute("src");
        load(index + 1);
      };
      // Give the server proxy time to finish its bounded upstream fetch.
      const timer = index + 1 < sources.length
        ? window.setTimeout(next, attempt.src.startsWith(proxyPath + "?") ? 15_000 : 10_000)
        : undefined;
      detach = () => {
        window.clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
      };
      img.onload = () => {
        detach();
        setResult({ url: original, proxyPath, image: img });
      };
      img.onerror = next;
      img.src = attempt.src;
    }
    load(0);
    return () => detach();
  }, [url, proxyPath]);

  if (!url) return [undefined, "failed"] as const;
  const current = result?.url === url && result.proxyPath === proxyPath ? result : undefined;
  const image = current?.image;
  const status: Status = image ? "loaded" : current ? "failed" : "loading";
  return [image, status] as const;
}
