import React from 'react';
import { createRoot } from 'react-dom/client';

export function Root(): React.ReactElement {
  return <div>Orchestra Web UI</div>;
}

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(<Root />);
}
