export const SCENE_STYLE = `
.hl-scenes{--s-ink:var(--ink,#222e36);--s-weak:var(--ink-soft,#566570);--s-main:var(--sheet,#fff);--s-border:var(--line-2,#d9e2e0);--s-quiet:var(--sheet-2,#f4f7f6);--s-color:#0b725c;--s-warn:#97530b;--s-tint:color-mix(in srgb,var(--s-color) 7%,var(--s-main));color:var(--s-ink);font-size:14px;line-height:1.55;container:hlscene/inline-size;min-width:0;display:flex;flex-direction:column;gap:14px;text-align:left;overflow-wrap:anywhere}
.hl-scenes *{box-sizing:border-box;min-width:0}
.hl-scenes button{font-family:inherit;cursor:pointer;line-height:1.45;text-transform:none;letter-spacing:inherit}
.hl-scenes button:disabled{cursor:default}
.hl-scenes :is(button,summary):focus-visible{outline:3px solid var(--s-color);outline-offset:3px}
.hl-scenes .hls-heading,.hl-scenes .hls-line,.hl-scenes .hls-title{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.hl-scenes .hls-heading strong{font-size:17px;letter-spacing:.02em}
.hl-scenes .hls-title{justify-content:flex-start}
.hl-scenes .hls-sub,.hl-scenes small{font-size:12px;color:var(--s-weak);font-weight:400}
.hl-scenes .hls-pill,.hl-scenes .hls-ok,.hl-scenes .hls-risk{display:inline-flex;align-items:center;gap:6px;font-weight:550;padding:3px 9px;font-size:12px;line-height:1.5;border-radius:50px;color:var(--s-color);background:color-mix(in srgb,var(--s-color) 10%,var(--s-main))}
.hl-scenes .hls-pill:before,.hl-scenes .hls-dot{display:inline-block;content:'';width:7px;height:7px;border-radius:50%;background:currentColor;flex-shrink:0}
.hl-scenes .hls-dot{color:var(--s-border)}
.hl-scenes .hls-dot.on{color:var(--s-color)}
.hl-scenes .hls-risk{color:var(--s-warn);background:color-mix(in srgb,var(--s-warn) 9%,var(--s-main))}
.hl-scenes .hls-flag{color:var(--s-warn);font-size:13px}
.hl-scenes .hls-choices{display:grid;gap:10px;grid-template-columns:repeat(5,minmax(0,1fr))}
.hl-scenes .hls-choice{--card:var(--s-color);display:flex;align-items:flex-start;flex-direction:column;gap:11px;position:relative;isolation:isolate;padding:16px;border:1px solid var(--s-border);background:var(--s-main);color:var(--s-ink);border-radius:14px;text-align:left;white-space:normal;cursor:pointer;box-shadow:0 2px 4px rgba(22,35,55,.02)}
.hl-scenes .hls-choice[data-scene=roleplay]{--card:#8456b8}
.hl-scenes .hls-choice[data-scene=daily]{--card:#b45436}
.hl-scenes .hls-choice[data-scene=autonomous]{--card:#266db6}
.hl-scenes .hls-choice[data-scene=custom]{--card:#657081}
.hl-scenes .hls-art{display:grid;place-items:center;border-radius:12px;height:38px;width:38px;flex-shrink:0;color:var(--card);background:color-mix(in srgb,var(--card) 10%,var(--s-main))}
.hl-scenes .hls-art svg{height:23px;width:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.7}
.hl-scenes .hls-copy{display:flex;flex-direction:column;gap:4px}
.hl-scenes .hls-copy b{font-size:15px;line-height:1.5;font-weight:680}
.hl-scenes .hls-choice:hover,.hl-scenes .hls-choice[aria-pressed=true]{border-color:var(--card)}
.hl-scenes .hls-choice[aria-pressed=true]{background:color-mix(in srgb,var(--card) 6%,var(--s-main));box-shadow:inset 0 0 0 1px var(--card)}
.hl-scenes .hls-choice[aria-pressed=true]:after{position:absolute;top:16px;right:16px;content:'';height:10px;width:5px;transform:rotate(45deg);border:solid var(--card);border-width:0 2px 2px 0}
.hl-scenes .hls-summary{display:flex;gap:20px;align-items:center;justify-content:space-between;border-radius:14px;border:1px solid var(--s-border);padding:17px 19px;background:var(--s-main)}
.hl-scenes .hls-info{display:flex;flex-direction:column;gap:8px}
.hl-scenes .hls-info .hls-line{justify-content:flex-start;font-size:15px}
.hl-scenes .hls-desc{font-size:13px}
.hl-scenes .hls-apply{display:flex;align-items:center;flex-direction:column;gap:6px;flex-shrink:0}
.hl-scenes .hls-tags{display:flex;gap:6px;flex-wrap:wrap}
.hl-scenes .hls-link{padding:2px 0;margin:0;background:none;box-shadow:none;border:0;color:var(--s-color);font-size:13px;font-weight:550}
.hl-scenes .hls-link:hover{text-decoration:underline;text-underline-offset:3px}
.hl-scenes .hls-primary{align-self:stretch;min-height:40px;min-width:116px;border-radius:10px;font-size:14px;color:#fff;background:#0a7058;border:1px solid transparent;justify-content:center}
.hl-scenes .hls-primary:disabled{background:var(--s-quiet);border:1px solid var(--s-border);color:var(--s-weak);opacity:1}
.hl-scenes .hls-primary:hover:not(:disabled){background:#075441}
.hl-scenes .hls-notice,.hl-scenes .hls-note{background:var(--s-tint);padding:11px 14px;border-radius:9px;color:var(--s-color);font-size:13px}
.hl-scenes .hls-note{background:var(--s-quiet);color:var(--s-weak)}
.hl-scenes .hls-diff{color:var(--s-weak);font-size:12px;line-height:1.75}
.hl-scenes .hls-small{margin-top:-6px}
.hl-scenes .hls-costs{display:flex;gap:12px;flex-direction:column;border-top:1px solid var(--s-border);padding-top:18px;margin-top:2px}
.hl-scenes .hls-meters{background:var(--s-quiet);display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-radius:12px;padding:15px 0}
.hl-scenes .hls-meter{padding:0 18px;display:flex;flex-direction:column;gap:2px;font-variant-numeric:tabular-nums}
.hl-scenes .hls-meter+.hls-meter{border-left:1px solid var(--s-border)}
.hl-scenes .hls-meter b{font-size:20px;font-weight:650;letter-spacing:-.012em}
.hl-scenes .hls-explain{margin-top:-5px}
.hl-scenes .hls-roster{margin-top:8px}
.hl-scenes .hls-table{background:var(--s-main);border-radius:12px;border:1px solid var(--s-border);font-size:13px}
.hl-scenes .hls-row{display:grid;grid-template-columns:1.2fr .76fr .96fr .88fr 1.85fr;gap:12px;align-items:center;padding:13px 16px}
.hl-scenes .hls-row+.hls-row{border-top:1px solid var(--s-border)}
.hl-scenes .hls-th{font-size:12px;color:var(--s-weak);padding-block:10px}
.hl-scenes .hls-module{display:flex;align-items:center;gap:10px}
.hl-scenes .hls-switch{display:inline-flex;align-items:center;width:31px;height:19px;border-radius:13px;background:color-mix(in srgb,var(--s-weak) 62%,var(--s-main));padding:3px;border:0;box-shadow:none;flex:none}
.hl-scenes .hls-switch[aria-checked=true]{background:#0a8162;justify-content:flex-end}
.hl-scenes .hls-switch:before{display:block;content:'';border-radius:50%;width:13px;height:13px;background:white}
.hl-scenes .hls-cell-label{display:none}
.hl-scenes .hls-name,.hl-scenes .hls-value{display:flex;flex-direction:column;gap:1px;font-variant-numeric:tabular-nums}
.hl-scenes .hls-number:after{content:' tokens';font-size:11px;color:var(--s-weak)}
.hl-scenes .hls-actions,.hl-scenes .hls-meaning,.hl-scenes .hls-muted-row{color:var(--s-weak);font-size:12px}
.hl-scenes .hls-meaning summary{cursor:pointer;line-height:1.65}
.hl-scenes .hls-meaning>div{padding:6px 0}
.hl-scenes .hls-more{align-self:center}
.hl-scenes .hls-footer{padding-bottom:8px}
.hl-scenes .hl-btn[aria-pressed=true]{color:var(--s-color);border-color:var(--s-color)}
@media(prefers-color-scheme:dark){
.hl-scenes{--s-ink:var(--ink,#ebf3f0);--s-weak:var(--ink-soft,#aabdb9);--s-main:var(--sheet,#182124);--s-border:var(--line-2,#384745);--s-quiet:var(--sheet-2,#222f30);--s-color:#7bd7bb;--s-warn:#ffc17f}
.hl-scenes .hls-choice[data-scene=roleplay]{--card:#ccadff}
.hl-scenes .hls-choice[data-scene=daily]{--card:#ffab8a}
.hl-scenes .hls-choice[data-scene=autonomous]{--card:#93bff7}
.hl-scenes .hls-choice[data-scene=custom]{--card:#a8b9cc}
}
@container hlscene (max-width:840px){
.hl-scenes .hls-choices{grid-template-columns:repeat(3,minmax(0,1fr))}
.hl-scenes .hls-choice{gap:8px;padding:12px}
.hl-scenes .hls-row{grid-template-columns:1.15fr 1fr 1fr;gap:7px 12px}
.hl-scenes .hls-actions{grid-column:1}
.hl-scenes .hls-meaning{grid-column:2/-1}
.hl-scenes .hls-th{display:none}
.hl-scenes .hls-cell-label{display:inline;font-size:12px;color:var(--s-weak)}
}
@container hlscene (max-width:580px){
.hl-scenes .hls-choices{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.hl-scenes .hls-choice:last-child{grid-column:1/-1;align-items:center;flex-direction:row;gap:12px}
.hl-scenes .hls-summary{flex-direction:column;align-items:stretch;gap:13px;padding:13px}
.hl-scenes .hls-apply{flex-direction:row;flex-wrap:wrap;align-items:center}
.hl-scenes .hls-primary{flex:1}
.hl-scenes .hls-copy b{font-size:14px}
.hl-scenes .hls-meter{padding:0 9px}
.hl-scenes .hls-meter b{font-size:16px}
.hl-scenes .hls-meters{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 0;padding:12px 4px}
.hl-scenes .hls-meter:last-child{grid-column:1/-1;border:0;display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px}
.hl-scenes .hls-row{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:12px}
.hl-scenes .hls-module{grid-column:1/-1}
.hl-scenes .hls-actions{grid-column:2;grid-row:1;text-align:right}
.hl-scenes .hls-module{grid-column:1;grid-row:1}
.hl-scenes .hls-meaning{grid-column:1/-1}
.hl-scenes .hls-name{font-size:13px}
.hl-scenes .hls-module{gap:6px}
.hl-scenes .hls-number{font-size:13px}
.hl-scenes .hls-heading{align-items:flex-start}
}
`
