import { StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { App } from './App.tsx'

const app = (
  <StrictMode>
    <App />
  </StrictMode>
)

// HMR で読み直されても、同じ root に描き直す
const hot: { root?: Root } = import.meta.hot.data
;(hot.root ??= createRoot(document.getElementById('root')!)).render(app)
