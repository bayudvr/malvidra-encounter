"use client";

import { useEffect, type MouseEvent } from "react";

const ACTIVITY_QUERY_KEY = "malvidra-discord-activity-query";

export function ActivityHubLink() {
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("frame_id")) {
      try {
        sessionStorage.setItem(ACTIVITY_QUERY_KEY, window.location.search);
      } catch {
        // The return link still works without restoring optional Activity context.
      }
    }
  }, []);

  function returnToHub(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    let search = window.location.search;
    if (!search) {
      try {
        search = sessionStorage.getItem(ACTIVITY_QUERY_KEY) ?? "";
      } catch {
        search = "";
      }
    }
    window.location.assign("/" + search);
  }

  return (
    <a
      href="/"
      onClick={returnToHub}
      className="font-medium text-amber-300 hover:text-amber-200"
    >
      ← Back to Malvidra Game Hub
    </a>
  );
}
