import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { connectLabFeed } from "./lib/feed";
import "./index.css";

connectLabFeed();

const rootElement = document.getElementById("root");
if (rootElement === null) throw new Error("mesh-lab: #root is missing from index.html");

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
