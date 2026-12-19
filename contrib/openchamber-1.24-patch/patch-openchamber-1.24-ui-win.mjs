#!/usr/bin/env node
/**
 * Idempotent UI patcher for OpenChamber 1.24.2 external `resources/web-dist/assets/` on Windows.
 *
 * Applies four quality-of-life fixes for running OpenChamber 1.24.2 with
 * `openchamber-droid-connector` on Windows:
 *   1. Adds the `factory` ("Factory (Droid)") provider entry to the Quota UI.
 *   2. Preserves paragraph breaks and bold styling in reasoning traces (Gemini).
 *   3. Renders `compact` tool card output as Markdown.
 *   4. Splits shell tool cards into `PowerShell` (`bash`) and `Niubash` (`niubash`)
 *      while keeping terminal icons, syntax highlighting, ANSI stripping, duration
 *      badges, and git refresh triggers for both.
 *
 * Usage:
 *   node contrib/openchamber-1.24-patch/patch-openchamber-1.24-ui-win.mjs <path-to-resources-dir>
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const resourcesDir = process.argv[2];
if (!resourcesDir) {
  console.error("Usage: node patch-openchamber-1.24-ui-win.mjs <OpenChamber-1.24.2/resources>");
  process.exit(1);
}

const assetsDir = join(resolve(resourcesDir), "web-dist", "assets");
const jsFile = join(assetsDir, "useAppFontEffects-DcdrFv2Z.js");
const cssFile = join(assetsDir, "index-AgOdanig.css");

for (const f of [jsFile, cssFile]) {
  if (!existsSync(f)) {
    console.error(`Expected OpenChamber 1.24.2 asset not found: ${f}`);
    process.exit(1);
  }
}

function applyPatches(filePath, patches) {
  let content = readFileSync(filePath, "utf8");
  let applied = 0;
  let already = 0;

  for (const { name, from, to } of patches) {
    if (content.includes(to)) {
      already += 1;
      continue;
    }
    const candidates = Array.isArray(from) ? from : [from];
    let matched;
    let idx = -1;
    for (const candidate of candidates) {
      const hit = content.indexOf(candidate);
      if (hit !== -1) {
        matched = candidate;
        idx = hit;
        break;
      }
    }
    if (idx === -1) {
      throw new Error(`[${name}] anchor not found in ${filePath}`);
    }
    if (content.indexOf(matched, idx + 1) !== -1) {
      throw new Error(`[${name}] anchor matched multiple times in ${filePath}`);
    }
    content = content.slice(0, idx) + to + content.slice(idx + matched.length);
    applied += 1;
  }

  if (applied > 0) writeFileSync(filePath, content, "utf8");
  console.log(`${filePath}: ${applied} applied, ${already} already present`);
}

const jsPatches = [
  {
    name: "quota-factory-provider",
    from: '{id:"xai",name:"xAI"}]',
    to: '{id:"xai",name:"xAI"},{id:"factory",name:"Factory (Droid)"}]',
  },
  {
    name: "reasoning-preserve-paragraphs",
    from: [
      'Rue=t=>typeof t!="string"||t.trim().length===0?"":t.split(`\n`).map(e=>e.replace(/^>\\s?/,"").trimEnd()).filter(e=>e.trim().length>0).join(`\n`).trim()',
      'Rue=t=>typeof t!="string"||t.trim().length===0?"":t.split(`\n`).map(e=>e.replace(/^>\\s?/,"").trim()).filter(Boolean).join(`\n`)',
    ],
    to: 'Rue=t=>typeof t!="string"||t.trim().length===0?"":t.split(`\n`).map(e=>e.replace(/^>\\s?/,"").trimEnd()).join(`\n`).replace(/\\n{3,}/g,`\n\n`).trim()',
  },
  {
    name: "compact-markdown-mode",
    from: 'v=u?.output&&u.output!=="auto"?u.output:null;',
    to: 'v=u?.output&&u.output!=="auto"?u.output:s.tool==="compact"?"markdown":null;',
  },
  {
    name: "compact-c3-onShowPopup",
    from: 'c.jsx(c3,{output:Ro(x),part:t,metadata:m,input:p,isStreaming:v})',
    to: 'c.jsx(c3,{output:Ro(x),part:t,metadata:m,input:p,isStreaming:v,onShowPopup:o})',
  },
  {
    name: "shell-git-refresh-set",
    from: 'Dq=new Set(["bash","edit","write","apply_patch","patch"])',
    to: 'Dq=new Set(["bash","niubash","edit","write","apply_patch","patch"])',
  },
  {
    name: "shell-display-names",
    from: 'bash:{displayName:"Shell Command",category:"system",outputLanguage:"text",inputFields:[{key:"command",label:"Command",type:"command",language:"bash"},{key:"description",label:"Description",type:"text"},{key:"timeout",label:"Timeout (ms)",type:"text"}]}',
    to: 'bash:{displayName:"PowerShell",category:"system",outputLanguage:"text",inputFields:[{key:"command",label:"Command",type:"command",language:"bash"},{key:"description",label:"Description",type:"text"},{key:"timeout",label:"Timeout (ms)",type:"text"}]},niubash:{displayName:"Niubash",category:"system",outputLanguage:"text",inputFields:[{key:"command",label:"Command",type:"command",language:"bash"},{key:"description",label:"Description",type:"text"},{key:"timeout",label:"Timeout (ms)",type:"text"}]}',
  },
  {
    name: "shell-command-extractor",
    from: 'if(e==="bash"){const s=n("command");if(s)return s}',
    to: 'if(e==="bash"||e==="niubash"){const s=n("command");if(s)return s}',
  },
  {
    name: "shell-tool-icon",
    from: 'o==="bash"||o==="shell"||o==="cmd"||o==="terminal"?c.jsx(Z,{name:"terminal-box",className:n})',
    to: 'o==="bash"||o==="niubash"||o==="shell"||o==="cmd"||o==="terminal"?c.jsx(Z,{name:"terminal-box",className:n})',
  },
  {
    name: "shell-ansi-strip",
    from: 'Pde=(t,e,n,s)=>{const o=t==="bash",i=o&&s!=="running"',
    to: 'Pde=(t,e,n,s)=>{const o=t==="bash"||t==="niubash",i=o&&s!=="running"',
  },
  {
    name: "shell-header-summary",
    from: 'if(t.tool==="bash"&&i?.command&&typeof i.command=="string")return i.command.split(',
    to: 'if((t.tool==="bash"||t.tool==="niubash")&&i?.command&&typeof i.command=="string")return i.command.split(',
  },
  {
    name: "shell-output-lang",
    from: 'Wde=(t,e,n,s)=>e.tool==="bash"?"bash":V2e(xD(t,e.tool,n),e.tool,s),Gde=(t,e,n)=>{const s=wD(t);return e.tool==="bash"?s:xD(s,e.tool,n)}',
    to: 'Wde=(t,e,n,s)=>e.tool==="bash"||e.tool==="niubash"?"bash":V2e(xD(t,e.tool,n),e.tool,s),Gde=(t,e,n)=>{const s=wD(t);return e.tool==="bash"||e.tool==="niubash"?s:xD(s,e.tool,n)}',
  },
  {
    name: "shell-c3-streaming",
    from: 'if(s.tool==="bash"&&d){let k;return e[11]!==m?',
    to: 'if((s.tool==="bash"||s.tool==="niubash")&&d){let k;return e[11]!==m?',
  },
  {
    name: "shell-c3-code-class",
    from: 'const w=s.tool==="bash"?"typography-code text-muted-foreground/90":void 0;',
    to: 'const w=s.tool==="bash"||s.tool==="niubash"?"typography-code text-muted-foreground/90":void 0;',
  },
  {
    name: "shell-body-streaming",
    from: 'v=t.tool==="bash"&&e.status==="running",w=f9(',
    to: 'v=(t.tool==="bash"||t.tool==="niubash")&&e.status==="running",w=f9(',
  },
  {
    name: "shell-body-input",
    from: '"command"in p&&typeof p.command=="string"&&t.tool==="bash"?zx(p,t.tool):',
    to: '"command"in p&&typeof p.command=="string"&&(t.tool==="bash"||t.tool==="niubash")?zx(p,t.tool):',
  },
  {
    name: "shell-body-scroll",
    from: 'return E(Y,{className:t.tool==="bash"?"p-1 rounded-none":"p-1",maxHeightClass:t.tool==="bash"?"max-h-[46vh]":void 0,followKey:v?x:void 0})',
    to: 'return E(Y,{className:t.tool==="bash"||t.tool==="niubash"?"p-1 rounded-none":"p-1",maxHeightClass:t.tool==="bash"||t.tool==="niubash"?"max-h-[46vh]":void 0,followKey:v?x:void 0})',
  },
  {
    name: "shell-body-running-output",
    from: 'O=e.status==="completed"&&"output"in e||t.tool==="bash"&&N;',
    to: 'O=e.status==="completed"&&"output"in e||(t.tool==="bash"||t.tool==="niubash")&&N;',
  },
  {
    name: "shell-body-pre",
    from: 'E(t.tool==="bash"?c.jsx("pre",{className:"tool-input-text whitespace-pre-wrap break-words typography-code text-muted-foreground/90 m-0 p-0",children:I}):',
    to: 'E(t.tool==="bash"||t.tool==="niubash"?c.jsx("pre",{className:"tool-input-text whitespace-pre-wrap break-words typography-code text-muted-foreground/90 m-0 p-0",children:I}):',
  },
  {
    name: "shell-body-input-surface",
    from: 'className:t.tool==="bash"?"tool-input-surface p-0 rounded-none":"tool-input-surface"',
    to: 'className:t.tool==="bash"||t.tool==="niubash"?"tool-input-surface p-0 rounded-none":"tool-input-surface"',
  },
  {
    name: "shell-suppress-redundant-title",
    from: 'if(v==="bash"){ot=null;break e}if(v==="apply_patch"){ot=null;break e}',
    to: 'if(v==="bash"||v==="niubash"){ot=null;break e}if(v==="apply_patch"){ot=null;break e}',
  },
  {
    name: "shell-duration-badge",
    from: 'v==="bash"&&typeof ae=="number"?c.jsx("span",{className:V("flex-shrink-0 tabular-nums text-muted-foreground/80",Ml),children:c.jsx(Rde,',
    to: '(v==="bash"||v==="niubash")&&typeof ae=="number"?c.jsx("span",{className:V("flex-shrink-0 tabular-nums text-muted-foreground/80",Ml),children:c.jsx(Rde,',
  },
  {
    name: "shell-permission-icon",
    from: 'n==="bash"||n==="shell"||n==="cmd"||n==="terminal"||n==="shell_command"?c.jsx(Z,{name:"terminal-box",className:e})',
    to: 'n==="bash"||n==="niubash"||n==="shell"||n==="cmd"||n==="terminal"||n==="shell_command"?c.jsx(Z,{name:"terminal-box",className:e})',
  },
];

const cssPatches = [
  {
    name: "reasoning-bold-emphasis",
    from: [
      '.markdown-content.markdown-reasoning strong,.markdown-content.markdown-reasoning b,.markdown-content.markdown-reasoning [data-markdown=strong],.markdown-content.markdown-reasoning [data-markdown=bold]{font-weight:inherit!important;color:inherit!important;font-style:inherit!important}',
      '.markdown-content.markdown-reasoning strong,.markdown-content.markdown-reasoning b,.markdown-content.markdown-reasoning [data-markdown=strong],.markdown-content.markdown-reasoning [data-markdown=bold]{font-weight:400!important;font-style:inherit!important}',
    ],
    to: '.markdown-content.markdown-reasoning strong,.markdown-content.markdown-reasoning b,.markdown-content.markdown-reasoning [data-markdown=strong],.markdown-content.markdown-reasoning [data-markdown=bold]{font-weight:600!important;color:var(--surface-foreground)!important;font-style:inherit!important}',
  },
];

applyPatches(jsFile, jsPatches);
applyPatches(cssFile, cssPatches);
