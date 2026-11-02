import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./admin-polish.css";
import "./support.css";
import "./depth.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
