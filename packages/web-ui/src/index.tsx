import React from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import {
  createIntelliJBridge,
  createMockBridge,
  createVsCodeBridge,
  detectHost,
} from './bridge/host-bridge.ts';
import { WebUiRpcClient } from './bridge/rpc-client.ts';
import { createOrchestraStore } from './store/orchestra-store.ts';
import { App } from './App.tsx';

const host = typeof window !== 'undefined' ? detectHost(window, window.location.search) : 'mock';
const bridge =
  host === 'vscode' ? createVsCodeBridge() : host === 'intellij' ? createIntelliJBridge() : createMockBridge();

const client = new WebUiRpcClient(bridge);
const store = createOrchestraStore({ client, bridge });

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(<App store={store} />);
}

