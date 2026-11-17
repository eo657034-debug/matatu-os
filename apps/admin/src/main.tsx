import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerAppShell } from "@matatu/ui";
import App from "./App";
import "./styles.css";
import "./admin-polish.css";
import "./support.css";
import "./depth.css";
import "./mobile.css";
import "@matatu/ui/pages.css";

registerAppShell(import.meta.env.PROD);
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
