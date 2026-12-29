// Knowledge management follows the host's light/dark palette and settings surfaces.
export const KNOWLEDGE_STYLES = `
.kn-page{display:grid;gap:16px;min-width:0;color:var(--bt-ink)}
.kn-page>h2{margin:0;font-size:22px;line-height:1.25;letter-spacing:-.02em}
.kn-page>p{margin:0;max-width:72ch;line-height:1.5}
.kn-jump{display:flex;gap:7px;flex-wrap:wrap}
.kn-jump button{min-height:32px;padding:6px 11px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);color:var(--bt-ink-2);font:500 12px var(--bt-font);cursor:pointer}
.kn-jump button:hover{background:var(--bt-hover);color:var(--bt-ink)}
.kn-page section{display:grid;align-content:start;gap:12px;min-width:0;padding:20px;border:1px solid var(--bt-line-2);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow)}
.kn-page h3,.kn-page h4,.kn-page p{margin:0}
.kn-page h3{font-size:16px;line-height:1.3;letter-spacing:-.01em}
.kn-page h4{font-size:14px;line-height:1.4}
.kn-page p{line-height:1.5}
.kn-page label:not(.kn-file-label){display:grid;gap:6px;justify-items:start;font-size:13px;font-weight:600;color:var(--bt-ink-2)}
.kn-page select,.kn-page input:not([type=checkbox]),.kn-page textarea{box-sizing:border-box;max-width:100%;min-height:38px;padding:8px 11px;color:var(--bt-ink);background:var(--bt-main);border:1px solid var(--bt-line-2);border-radius:8px;font:inherit;font-weight:400}
.kn-page select{min-width:min(100%,240px)}
.kn-page input:not([type=checkbox]){width:min(100%,440px)}
.kn-page textarea{width:100%;min-height:190px;resize:vertical;line-height:1.5}
.kn-page input:focus-visible,.kn-page select:focus-visible,.kn-page textarea:focus-visible,.kn-page button:focus-visible,.kn-page [tabindex]:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.kn-page section>button{justify-self:start}
.kn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.kn-list{display:grid;gap:8px;min-width:0}
.kn-inline{display:flex;align-items:end;gap:10px;flex-wrap:wrap}
.kn-inline label{flex:1 1 230px;min-width:0}
.kn-inline label select{width:100%}
.kn-inline button{flex:none}
.kn-file-window{height:clamp(12rem,35vh,22rem);min-height:0;box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;align-content:start;grid-auto-rows:max-content;border:1px solid var(--bt-line-2);border-radius:10px;background:var(--bt-main);padding:4px 10px}
.kn-item{display:flex;justify-content:space-between;align-items:center;gap:12px;min-width:0;padding:10px 2px;overflow-wrap:anywhere;border-bottom:1px solid var(--bt-line)}
.kn-item:last-child{border-bottom:0}
.kn-item>span,.kn-item>div,.kn-file-label{min-width:0}
.kn-file-label{display:flex;align-items:flex-start;gap:8px;font-size:13px}
.kn-item button{flex:none}
.kn-proposal-meta{display:grid;gap:4px;min-width:0}
.kn-proposal-meta strong{font-size:14px;overflow-wrap:anywhere}
.kn-proposal-meta span{font-size:12px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.kn-text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow:auto}
.kn-muted{color:var(--bt-ink-2);font-size:13px;line-height:1.5}
.kn-index-status{display:grid;gap:8px;padding:11px 13px;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-main);font-size:13px;line-height:1.5}
.kn-empty{padding:15px;border:1px dashed var(--bt-line-2);border-radius:10px;color:var(--bt-ink-2);font-size:13px;background:var(--bt-main)}
.kn-review{display:grid;gap:14px;min-width:0;padding:16px;border:1px solid color-mix(in srgb,var(--bt-accent) 32%,var(--bt-line-2));border-radius:12px;background:color-mix(in srgb,var(--bt-accent) 4%,var(--bt-card))}
.kn-review .kn-preview{padding:12px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card)}
.kn-review .kn-text{margin:10px 0 0;padding:10px;border-radius:8px;background:var(--bt-main);font:12px/1.5 var(--bt-mono)}
.kn-page .kn-primary:not(:disabled){color:var(--bt-card);background:var(--bt-ink);border-color:transparent}
.kn-page .kn-danger:not(:disabled){color:var(--bt-danger)}
.kn-pager{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;color:var(--bt-ink-2);font-size:12px}
.kn-page .kn-page-number{width:5em!important;min-height:30px}
.kn-pager [aria-current=page]{background:var(--bt-accent-soft);color:var(--bt-ink);opacity:1}
.kn-feedback{padding:12px 14px;border-radius:8px;background:var(--bt-accent-soft);font-size:13px}
.kn-page .kn-error{padding:12px 14px;border-radius:8px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:13px}
@media(max-width:600px){.kn-page{gap:12px}.kn-page section{padding:15px}.kn-review{padding:12px}.kn-inline{align-items:stretch}.kn-inline label{flex-basis:100%}.kn-inline button{align-self:flex-start}.kn-item{align-items:flex-start}.kn-pager{justify-content:flex-start}}
`
