import { validBrowserChecks } from "../../src/applications/browser-check-contract.mjs";

export function calculusSteps() {
  const steps: unknown = [
    { kind: "fill", selector: "#entry", value: "-1" },
    { kind: "assert-number", selector: "#slope", value: -2, tolerance: 0 },
    { kind: "fill", selector: "#entry", value: "2" },
    { kind: "assert-number", selector: "#slope", value: 4, tolerance: 0 },
    { kind: "wheel", selector: "#graph", at: { x: .5, y: .5 }, deltaY: -160 },
    { kind: "assert-number", selector: "#scale", value: 50, tolerance: 0 },
    { kind: "drag", selector: "#graph", from: { x: 400 / 600, y: .125 }, to: { x: 250 / 600, y: .5 } },
    { kind: "assert-changed", selector: "#graph" },
    { kind: "assert-number", selector: "#abscissa", value: -1, tolerance: .02 },
    { kind: "assert-number", selector: "#slope", value: -2, tolerance: .04 },
    { kind: "assert-line", selector: "#tangent", from: { x: 200 / 600, y: .25 }, to: { x: .5, y: .75 }, tolerance: 2 },
    { kind: "click", selector: "#reset" },
    { kind: "assert-number", selector: "#slope", value: 4, tolerance: 0 },
  ];
  if (!validBrowserChecks(steps)) throw new Error("微积分页面手势与独立断言无法进入冻结步骤");
  return steps;
}

export function calculusPage(defect: "value" | "line" | "reset" | "none") {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>二次函数的切线</title>
  <style>body{font:18px system-ui;background:#f4f6fa;color:#152337}main{width:600px;margin:48px auto}
  svg{display:block;background:white;margin-bottom:16px;touch-action:none}button,input{font:inherit}input{width:80px}button{float:right}</style>
  <main><h1>拖动切点，观察 y = x²</h1><p>在图上滚轮缩放。每单位 <output id="scale"></output> 像素</p>
  <svg id="graph" viewBox="0 0 600 400" width="600" height="400">
    <g id="axes"></g><path id="curve" fill="none" stroke="#7080cc" stroke-width="3"/>
    <line id="tangent" stroke="#be481c" stroke-width="3"/><circle id="point" r="8" fill="#163470"/></svg>
  <button type="button" id="reset">复位</button><label>输入 x <input id="entry" value="2"></label>
  切点 x = <output id="abscissa"></output>，斜率 = <output id="slope"></output></main>
  <script type="module">
  const get=id=>document.getElementById(id), graph=get("graph"), bug="${defect}";
  let x=2, unit=30, dragging=false, dragged=false;
  const px=x=>300+x*unit, py=y=>250-y*unit;
  function render(moving=false) {
    let ticks='<path d="M0 250 H600 M300 0 V400" stroke="black"/>';
    for(let n=-5;n<=5;n++) ticks+='<text x="'+px(n)+'" y="270">'+n+'</text><text x="278" y="'+py(n)+'">'+n+'</text>';
    get("axes").innerHTML=ticks;
    get("curve").setAttribute("d",Array.from({length:121},(_,i)=> (i?"L":"M")+px(i/10-6)+" "+py((i/10-6)**2)).join(" "));
    get("abscissa").textContent=x;
    get("point").setAttribute("cx",px(x));get("point").setAttribute("cy",py(x*x));get("scale").textContent=unit;
    if(!moving||bug!=="value") get("slope").textContent=2*x;
    if(!moving||bug!=="line") {
      const y=t=>2*x*t-x*x;
      for (const [i,t] of [[1,x-1],[2,x+1]]) {
        get("tangent").setAttribute("x"+i,px(t));get("tangent").setAttribute("y"+i,py(y(t)));
      }
    }
  }
  graph.addEventListener("wheel",e=>{e.preventDefault();if(e.isTrusted){unit=e.deltaY<0?50:30;render()}},{passive:false});
  graph.onpointerdown=e=>{if(!e.isTrusted || e.target!==get("point"))return; dragging=true;graph.setPointerCapture(e.pointerId)};
  graph.onpointermove=e=>{if(dragging&&e.buttons===1){x=Math.round((e.clientX-graph.getBoundingClientRect().left-300)/unit*10)/10;dragged=true;render(unit===50)}};
  graph.onpointerup=()=>{dragging=false};
  get("entry").oninput=e=>{x=Number(e.target.value);render()};
  get("reset").onclick=()=>{const stale=bug==="reset"&&dragged&&unit===50;x=2;unit=30;render();if(stale)get("slope").textContent=-2};
  render();
  </script></html>`;
}
