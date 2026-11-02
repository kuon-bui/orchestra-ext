import React from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { createMockBridge, createVsCodeBridge } from './bridge/host-bridge.ts';
import { WebUiRpcClient } from './bridge/rpc-client.ts';
import { createOrchestraStore } from './store/orchestra-store.ts';
import { App } from './App.tsx';

const bridge = typeof window !== 'undefined' && window.acquireVsCodeApi
  ? createVsCodeBridge()
  : createMockBridge();

const client = new WebUiRpcClient(bridge);
const store = createOrchestraStore({ client, bridge });

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(<App store={store} />);
}

