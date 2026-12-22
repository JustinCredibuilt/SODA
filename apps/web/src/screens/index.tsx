import type { IconName } from "../kit/Icon.tsx";
import { useRoute } from "../lib/router.ts";
import { Overview } from "./Overview.tsx";
import { Sites, SiteDetail } from "./Sites.tsx";
import { Explorer } from "./Explorer.tsx";
import { Access } from "./Access.tsx";
import { People } from "./People.tsx";
import { Groups } from "./Groups.tsx";
import { Reports } from "./Reports.tsx";
import { Scans } from "./Scans.tsx";
import { Settings } from "./Settings.tsx";
import { Search } from "./Search.tsx";

export interface ScreenDef {
  id: string;
  label: string;
  icon: IconName;
  /** The screen manages its own scrolling (grids). */
  noScroll?: boolean;
}

export const SCREENS: ScreenDef[] = [
  { id: "overview", label: "Overview", icon: "computer" },
  { id: "sites", label: "Sites", icon: "globe", noScroll: true },
  { id: "explorer", label: "Explorer", icon: "folderOpen", noScroll: true },
  { id: "access", label: "Access", icon: "key", noScroll: true },
  { id: "people", label: "People", icon: "people", noScroll: true },
  { id: "groups", label: "Groups", icon: "team", noScroll: true },
  { id: "reports", label: "Reports", icon: "chart", noScroll: true },
  { id: "scans", label: "Scans", icon: "scan", noScroll: true },
  { id: "settings", label: "Settings", icon: "gear" },
];
export const SEARCH: ScreenDef = { id: "search", label: "Search", icon: "search", noScroll: true };

export function Screen({ id }: { id: string }) {
  const r = useRoute();
  switch (id) {
    case "sites":
      return r.parts[1] ? <SiteDetail key={r.parts[1]} siteKey={Number(r.parts[1])} /> : <Sites />;
    case "explorer":
      return <Explorer />;
    case "access":
      return <Access />;
    case "people":
      return <People />;
    case "groups":
      return <Groups />;
    case "reports":
      return <Reports />;
    case "scans":
      return <Scans />;
    case "settings":
      return <Settings />;
    case "search":
      return <Search />;
    default:
      return <Overview />;
  }
}
