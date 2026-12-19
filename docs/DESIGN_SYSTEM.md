# Design system

TomTrader's visual language follows the **Tiger Trade** app: orange brand accent, rounded cards on a soft neutral bed (near-black in dark mode), filled red/green percentage pills, bold tabular numerals and a persistent bottom tab bar on phones. The goal is the density and confidence of a modern retail trading app without copying any proprietary logos, icons or illustrations — the wordmark and candlestick mark are TomTrader's own.

The system font stack covers SF/Segoe/system sans and PingFang/Microsoft YaHei CJK. Tabular numerals align prices, times and table columns. Body text is 13px; page titles are 22px bold and the instrument price on the detail card is 38px bold, coloured by direction.

## Theme tokens

Design tokens live in `src/app/globals.css` and switch by a single class on `<html>` (user preference wins over the OS):

| Token | Light | Dark | Role |
|---|---|---|---|
| `--t-canvas` | `#f3f4f7` | `#0b0c0f` | page bed |
| `--t-surface` | `#ffffff` | `#14161a` | cards, bars, panels |
| `--t-surface-alt` / `--t-surface-inset` | `#f7f8fa` / `#eef0f4` | `#191c21` / `#0f1114` | zebra rows, pills, inputs |
| `--t-line` / `--t-line-strong` | `#e6e8ee` / `#d4d8e0` | `#262a32` / `#363c47` | hairlines and dividers |
| `--t-ink` → `--t-ink-faint` | `#111318` → `#a5abb8` | `#f2f4f7` → `#5e6675` | text hierarchy |
| `--t-accent` | `#ff6a00` | `#ff7a1a` | Tiger orange: selection, primary actions, focus, links |
| `--t-accent-soft` | `#fff1e5` | `rgba(255,122,26,.14)` | active nav / chip background |
| `--tt-green` / `--tt-red` | `#0a9d5c` / `#e5373f` | `#1ecb7c` / `#ff4d57` | data colours |
| `--tt-green-soft` / `--tt-red-soft` | tinted | tinted | pills, quality badges, P&L highlights |
| `--t-warn` / `--t-danger` / `--t-info` | `#c2740a` / `#e5373f` / `#2a6fd6` | `#f5a524` / `#ff4d57` / `#6ea3ff` | semantic states |
| `--t-radius` / `-sm` / `-lg` | 14 / 10 / 20px | same | cards, controls, modals |
| `--t-shadow-card` / `--t-shadow-pop` | soft | inset hairline | cards, floating dialogs |

Price-convention attributes (`data-price-convention="cn" | "intl"`) swap `--t-up` / `--t-down` and their `-soft` / `-strong` variants globally, so the filled pills, change text, sparklines, heatmap ramp and trading buttons follow the user's convention — red-up/green-down or green-up/red-down — without any component branching on colour. Direction is still carried by sign/glyph and the +/− prefix, so meaning survives greyscale.

No gradients, glassmorphism, glow or decorative animation. Colour is data (up/down) or state (selection, focus, alert).

## Surfaces and components

- **Cards** — `.tt-card` (surface, 1px line, 14px radius, soft shadow) wraps every `Block`, the instrument header, the Tom Account summary and the top overview strip.
- **Change pills** — `.tt-pill` + `.tt-pill-up|down|flat` render percentages as filled white-on-red/green badges (Tiger's signature row element). `ChangeText variant="pill"` is used in index rows, watchlist tables, compact cells, movers, context-panel rows and the trade ticket.
- **Buttons** — rounded 10px controls; `primary` is orange with white text, `default` is a bordered surface button, `ghost` is icon/subtle. Buy/Sell actions on detail and trade pages use `--t-up` / `--t-down` fills.
- **Segmented controls** — inset track with a filled orange pill for the active option (chart ranges, watchlist groups, heatmap pools, order type, settings).
- **Chips** — watchlist groups and panel groups are rounded-full; the active chip is filled orange.
- **Badges** — data-quality, market-state and paper-order status badges are rounded-full pills with tinted backgrounds and an explicit label; they are never hidden behind tooltips.
- **Navigation** — left sidebar (196px, 52px collapsed) with section labels and an orange active row (soft orange background, 3px orange indicator, orange icon/text). Collapsed it becomes an icon rail. Phones get a five-item bottom tab bar (Overview, Markets, Watchlist, Trade, Portfolio) with icons, orange active state and a 3px underline pill. The right context panel (316px) is hideable.
- **Top bar** — 46px; orange rounded-square candlestick mark, pill search field with ⌘K hint, market-open LED, local clock, rounded connection status pill, theme toggle and settings.
- **Typography** — `.section-title` is 13px bold ink (no uppercase tracking); table headers and group labels stay small, uppercase and faint; numbers always use tabular figures (`.num`).

## Charts

`PriceChart` mirrors the tokens with literal hex values (lightweight-charts needs concrete colours): orange accent line/area, red/green candles by convention, subtle grid lines, crosshair OHLCV legend, volume histogram, nine ranges (1D…MAX), line/area/candles, and timezone notes. `Treemap` consumes `--t-up/--t-down` via CSS `color-mix`, so the heatmap follows the convention automatically.

## Layout

Desktop shell: top bar, ticker tape (26px), three-column grid (sidebar · main · context panel). Main column scrolls independently and is capped at 1420px (1680px for wide pages such as Tom Account). Breakpoints 1920×1080, 1440×900, 1280×800, 768×1024 and 390×844 are exercised in acceptance; no horizontal overflow at any of them.

The **Tom Account** page follows the Tiger Trade "Trade" tab: account summary card on top, order ticket on the right, positions / open orders / history below, virtual cash wallets and rules alongside.

## Relationship to other products

The visual direction is intentionally modelled on Tiger Trade's app for a user-requested restyle. It is a design-language reinterpretation built from TomTrader's own components and tokens: no Tiger Brokers logo, trademark, icon set, illustration or other protected asset is used. Other reference points from the original brief (Apple Stocks' focused quote reading, TradingView's chart controls, Bloomberg's density) remain as hierarchy guidance.
