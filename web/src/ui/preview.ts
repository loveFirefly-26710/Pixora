import { h } from "../core/dom";

/** Shared feedback for both zoomable viewers. Keep the navigation usable on failure. */
export function previewSource(stage:HTMLElement,image:HTMLImageElement) {
  const status=h("div.ff-preview-status",{role:"status",hidden:true});
  const retry=h("button.btn.sm",{type:"button",text:"重新加载"});
  stage.append(status);
  image.decoding="async";
  let source="";
  function load(url:string) {
    source=url;
    image.style.visibility="hidden";
    status.hidden=false;
    status.textContent="正在载入原图…";
    image.src=url;
    if(image.complete&&image.naturalWidth)ready();
  }
  function ready(){
    image.style.visibility="";
    status.hidden=true;
  }
  image.addEventListener("load",ready);
  image.addEventListener("error",()=>{
    status.hidden=false;
    status.replaceChildren("原图暂时无法显示",retry);
  });
  retry.onclick=e=>{e.stopPropagation();load(source)};
  return load;
}
