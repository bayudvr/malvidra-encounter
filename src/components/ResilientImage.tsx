"use client";

import { useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";

import { imageSources } from "@/lib/encounter-activity";
import { ImageProxyContext } from "@/lib/image-proxy-context";

type Props = Omit<ComponentProps<"img">, "src" | "srcSet" | "onError"> & {
  src: string;
  alt: string;
  fallback: ReactNode;
};

export function ResilientImage(props: Props) {
  const proxyPath = useContext(ImageProxyContext);
  return <ImageAttempts key={JSON.stringify([props.src, proxyPath])} {...props} proxyPath={proxyPath} />;
}

function ImageAttempts({ src, alt, proxyPath, fallback, ...props }: Props & { proxyPath: string }) {
  const [attempt, setAttempt] = useState(0);
  const imageRef = useRef<HTMLImageElement>(null);
  const sources = imageSources(src, proxyPath);
  const source = sources[attempt];
  const hasFallback = attempt + 1 < sources.length;

  useEffect(() => {
    if (!hasFallback || props.loading === "lazy") return;
    const timer = window.setTimeout(() => {
      if (!imageRef.current?.naturalWidth) {
        setAttempt((current) => current === attempt ? current + 1 : current);
      }
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [attempt, hasFallback, props.loading]);

  if (!source) return fallback;

  return (
    // eslint-disable-next-line @next/next/no-img-element -- URL and dimensions are user-provided.
    <img
      {...props}
      ref={imageRef}
      key={source}
      src={source}
      alt={alt}
      onError={() => setAttempt((current) => current === attempt ? current + 1 : current)}
    />
  );
}
