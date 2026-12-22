import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./kit/win95.css";
import { iconDataUrl } from "./kit/Icon.tsx";
import { Boot } from "./Boot.tsx";

const favicon = document.querySelector<HTMLLinkElement>("link[rel=icon]");
if (favicon) favicon.href = iconDataUrl("soda");

const qc = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 10 * 60_000,
      retry: (n, e) => n < 2 && !/4\d\d|VALIDATION|FORBIDDEN|NOT_FOUND/.test(String((e as { code?: string; status?: number }).code ?? (e as { status?: number }).status)),
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <Boot />
    </QueryClientProvider>
  </StrictMode>,
);
