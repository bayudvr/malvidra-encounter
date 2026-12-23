"use client";

import { createContext } from "react";

import { imageProxyPath } from "@/lib/encounter-activity";

export const ImageProxyContext = createContext(imageProxyPath());
