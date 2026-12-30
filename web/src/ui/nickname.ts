import { h } from "../core/dom";
import { field, textInput } from "./widgets";

const LIMIT=16;
const rule="2–16 个字符，可用汉字、字母、数字、下划线、短横线和间隔号（·）";

// Count Unicode code points as the server does. Never interrupt IME composition.
export function nicknameControl(initial=""){
  const input=textInput({value:initial,name:"nickname",placeholder:"输入你的昵称"});
  input.setAttribute("autocomplete","nickname");
  input.spellcheck=false;
  const count=h("span.nick-count",{"aria-hidden":"true"});
  const tip=h("div.tip",{id:"nick-rule",text:rule});
  const error=h("div.nick-error",{id:"nick-error",role:"status"});
  input.setAttribute("aria-describedby","nick-rule nick-error");
  const node=field("昵称",h("div.nick-input",null,input,count));
  node.classList.add("nick-field");
  node.append(tip,error);
  let composing=false;
  function validate(touched=true){
    const chars=Array.from(input.value);
    count.textContent=chars.length+" / "+LIMIT;
    const value=input.value.trim();
    const problem=chars.length>LIMIT?"昵称最多 16 个字符，请缩短后再保存。":
      Array.from(value).length<2?"昵称至少需要 2 个字符。":
      !/^[\p{L}\p{N}_·-]+$/u.test(value)?"请去掉空格或其他特殊符号。":"";
    error.textContent=touched?problem:"";
    input.setAttribute("aria-invalid",String(touched&&!!problem));
    return !problem&&!composing;
  }
  input.addEventListener("compositionstart",()=>{composing=true});
  input.addEventListener("compositionend",()=>{composing=false;input.dispatchEvent(new Event("input"))});
  input.addEventListener("input",()=>{if(!composing)validate()});
  validate(false);
  return {node,input,validate};
}
