# Response Formatting Preferences

## Before vs. After Summary Tables
- Whenever presenting a **Before vs. After** comparison or optimization summary table (e.g., latency, token count, LLM calls, cost, or performance metrics), always render the table as a crisp, high-resolution **`.jpg`** image (using Python/Pillow into the conversation's artifact directory, verified visually before replying) and embed it directly in the chat response with a clickable file link.
- Keep the design clean and minimal using the app's warm dark + Claude Orange palette from `frontend/src/styles/global.css` (clear column alignment, no text clipping):
  - Surfaces: background `#0a0806`, card `#141210`, table `#181513` / `#151210`, header `#211c19`, borders `#2d2622` / `#332a25`.
  - Accents: primary orange `#d97757`, light orange `#eba184`, muted orange highlight column (`Net Savings`) `#2b1308` / `#241007` with `#36180b` header and `#d97757` divider.
  - Text: primary `#f4f4f5`, body `#d4d4d8`, muted `#a1a1aa`, negative/before highlight `#f87171`.
  - For implemented changes, label columns simply **Before**, **After**, and **Net Savings** (do not include plan/option labels like "Option A/B" or "IMPLEMENTED" badges).
  - Keep the image strictly focused on the metrics table and model/pricing header — omit extra footer callouts (e.g., "Bonus Fix") and test-pass counts (e.g., "unit tests passing").
