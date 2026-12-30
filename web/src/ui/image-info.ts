import {h} from "../core/dom";
import {request} from "../core/api";
import {openModal} from "../core/modal";
import {toastError,toastOk} from "../core/toast";
import type {ImageItem} from "../core/types";
import {field} from "./widgets";

/** 单张图片的后期编辑：标题、标签、公开/私有。 */
export function editImageInfo(item: ImageItem, changed:()=>void): void {
  const titleInput = h("input.f", {
    value: item.title ?? "",
    placeholder: "留空则显示原始文件名",
    maxlength: "255",
  });
  const tagsInput = h("input.f", {
    value: item.tags.join(", "),
    placeholder: "风景,旅行",
  });
  const visibilitySelect = h(
    "select.f",
    null,
    h("option", { value: "private", text: "私有（仅本人与管理员可见）" }),
    h("option", { value: "public", text: "公开（会出现在广场，直链可匿名访问）" }),
  );
  visibilitySelect.value = item.visibility;

  const handle = openModal({
    title: "编辑图片信息",
    body: [
      field("标题", titleInput),
      field("标签", tagsInput, "逗号分隔；留空表示清空标签。"),
      field("可见性", visibilitySelect),
    ],
    footer: [
      h("button.btn", { type: "button", text: "取消", on: { click: () => handle.close() } }),
      h("button.btn.pri", {
        type: "button",
        text: "保存",
        on: {
          click: async () => {
            const title = titleInput.value.trim();
            const tags = tagsInput.value
              .split(/[,，\s]+/)
              .map((tag) => tag.trim())
              .filter(Boolean);
            const visibility = visibilitySelect.value === "public" ? "public" : "private";
            try {
              await request(`/images/${item.id}`, {
                method: "PATCH",
                json: { title: title || null, tags, visibility },
              });
              item.title = title || null;
              item.tags = tags;
              item.visibility = visibility;
              changed();
              handle.close();
              toastOk("已更新图片信息");
            } catch (err) {
              toastError(err);
            }
          },
        },
      }),
    ],
  });
}
