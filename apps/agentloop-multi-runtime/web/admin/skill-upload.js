import { escape as e, icon } from "./console-ui.js";

export function skillUploadSteps(current = 0) {
  return `<ol class="skill-upload-steps" aria-label="Skill 上传流程">${["选择文件", "确认元数据", "保存 Skill"].map((label, index) => `<li class="${index === current ? "current" : index < current ? "complete" : ""}" ${index === current ? 'aria-current="step"' : ""}><span>${index < current ? icon("check") : index + 1}</span>${label}</li>`).join("")}</ol>`;
}
const uploadIcon = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>';
const sizeLabel = size => size < 1024 * 1024 ? `${Math.max(1, Math.ceil(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;

export function openSkillUpload({ api, perform, notify, reload, editDraft }) {
  if (document.getElementById("skill-upload-dialog")) return;
  const dialog = document.createElement("dialog");
  dialog.id = "skill-upload-dialog";
  dialog.className = "skill-upload-dialog";
  dialog.setAttribute("aria-labelledby", "skill-upload-title");
  dialog.innerHTML = `<header class="skill-upload-heading"><div><h2 id="skill-upload-title">上传 Skill</h2><p>将 Skill 包导入资产库，确认后保存即可绑定。</p></div><button type="button" class="icon-button" data-close aria-label="关闭">${icon("close")}</button></header>
    <form id="skill-upload-form" novalidate>
      <div class="skill-upload-body">
        ${skillUploadSteps()}
        <div data-file-stage>
          <div class="skill-upload-label"><strong>Skill 安装包</strong><span>ZIP 格式 · 最大 90 MB</span></div>
          <input type="file" id="skill-upload-file" class="skill-upload-input" accept=".zip" aria-label="选择 Skill ZIP 文件" tabindex="-1">
          <button type="button" class="skill-upload-dropzone" data-choose aria-describedby="skill-package-help"><span class="skill-upload-glyph">${uploadIcon}</span><strong>点击选择文件，或拖拽到这里</strong><span>支持单个 Skill，也支持包含多个 Skill 的 ZIP</span><span class="skill-upload-picker">选择 ZIP 文件</span></button>
          <div class="skill-upload-file" data-selected hidden><span class="skill-upload-file-icon">${icon("box")}</span><div><strong data-file-name></strong><span data-file-size></span></div><button type="button" class="link-button" data-replace>更换</button><button type="button" class="icon-button" data-remove aria-label="移除文件">${icon("close")}</button></div>
          <aside class="skill-upload-help" id="skill-package-help"><span>${icon("box")}</span><div><strong>包内需包含 SKILL.md</strong><p>系统会读取说明与元数据。检查通过后，仍需确认元数据并保存，才能绑定到 Agent。</p></div></aside>
        </div>
        <p class="dialog-error" id="skill-upload-error" role="alert"></p>
        <div id="skill-upload-results" class="skill-upload-results" hidden></div>
      </div>
      <footer class="skill-upload-footer"><span data-upload-hint>上传后生成草稿</span><div><button type="button" data-close>取消</button><button class="primary" type="submit" disabled>上传并检查 ${icon("chevron")}</button></div></footer>
    </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form"), input = dialog.querySelector("input"), submit = dialog.querySelector('[type="submit"]');
  const zone = dialog.querySelector("[data-choose]"), selected = dialog.querySelector("[data-selected]"), error = dialog.querySelector("#skill-upload-error"), hint = dialog.querySelector("[data-upload-hint]");
  let file, uploading = false;
  const isActive = () => dialog.isConnected && dialog.open;
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.querySelectorAll("[data-close]").forEach(button => button.onclick = () => dialog.close());
  const choose = () => { if (!uploading) input.click(); };
  zone.onclick = choose;
  dialog.querySelector("[data-replace]").onclick = choose;
  function selectFile(files) {
    if (uploading) return;
    file = undefined;
    error.textContent = "";
    const candidate = files[0];
    if (files.length > 1) error.textContent = "一次请选择一个 ZIP；多个 Skill 可以放在同一个 ZIP 内。";
    else if (candidate && !/\.zip$/i.test(candidate.name)) error.textContent = "请选择 ZIP 格式的 Skill 安装包。";
    else if (candidate?.size > 90 * 1024 * 1024) error.textContent = "ZIP 大小不能超过 90 MB。";
    else if (candidate?.size === 0) error.textContent = "文件为空，请重新选择 Skill 安装包。";
    else file = candidate;
    zone.hidden = !!file;
    selected.hidden = !file;
    submit.disabled = !file;
    if (file) {
      dialog.querySelector("[data-file-name]").textContent = file.name;
      dialog.querySelector("[data-file-size]").textContent = `${sizeLabel(file.size)} · ZIP 安装包`;
      hint.textContent = "已选择 1 个文件";
    } else { input.value = ""; hint.textContent = "上传后生成草稿"; }
  }
  input.onchange = () => selectFile([...input.files]);
  dialog.querySelector("[data-remove]").onclick = () => { selectFile([]); zone.focus(); };
  let dragDepth = 0;
  const fileStage = dialog.querySelector("[data-file-stage]");
  fileStage.addEventListener("dragenter", event => { event.preventDefault(); if (!uploading) { dragDepth++; fileStage.classList.add("drag-over"); } });
  fileStage.addEventListener("dragover", event => { event.preventDefault(); event.dataTransfer.dropEffect = uploading ? "none" : "copy"; });
  fileStage.addEventListener("dragleave", event => { event.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; fileStage.classList.remove("drag-over"); } });
  fileStage.addEventListener("drop", event => { event.preventDefault(); dragDepth = 0; fileStage.classList.remove("drag-over"); selectFile([...event.dataTransfer.files]); });
  form.onsubmit = async event => {
    event.preventDefault();
    if (!file || uploading || submit.disabled) return;
    const uploadedFile = file;
    await perform(async () => {
      uploading = true;
      input.disabled = true;
      selected.querySelectorAll("button").forEach(button => button.disabled = true);
      submit.textContent = "正在上传并检查…";
      hint.textContent = "关闭窗口后，上传仍会继续";
      try {
        const bytes = new Uint8Array(await uploadedFile.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const result = await api("/skill-drafts", { archiveName: uploadedFile.name, archiveBase64: btoa(binary) });
        await reload().catch(() => notify("上传检查已完成，资产列表刷新失败，请刷新页面查看草稿。", true));
        if (!isActive()) { notify(`上传检查完成，生成 ${result.drafts.length} 个草稿，请在待确认草稿中查看。`); return; }
        if (result.drafts.length === 1 && !result.diagnostics.length) {
          dialog.close();
          await editDraft(result.drafts[0].draftId);
          return;
        }
        fileStage.hidden = true;
        dialog.querySelector(".skill-upload-steps").outerHTML = skillUploadSteps(result.drafts.length ? 1 : 0);
        const results = dialog.querySelector("#skill-upload-results");
        results.hidden = false;
        results.innerHTML = `<div class="skill-upload-result-heading">${icon(result.drafts.length ? "check" : "warning")}<div><h3>${result.drafts.length ? `已生成 ${result.drafts.length} 个草稿` : "没有可导入的 Skill"}</h3><p>${result.drafts.length ? "逐个确认元数据，再发布需要的版本。" : "请检查包内的 SKILL.md 和目录结构后重新上传。"}</p></div></div>${result.drafts.map(draft => `<div class="skill-upload-result-row"><strong>${e(draft.declaration.identity.name)}</strong><button type="button" class="link-button" data-open-draft="${e(draft.draftId)}">确认元数据 ${icon("chevron")}</button></div>`).join("")}${result.diagnostics.length ? `<div class="skill-upload-diagnostics"><strong>${result.diagnostics.length} 项未能导入</strong>${result.diagnostics.map(issue => `<p><span>${e(issue.package)}</span><code>${e(issue.code)}</code></p>`).join("")}</div>` : ""}`;
        results.querySelectorAll("[data-open-draft]").forEach(button => button.onclick = () => { dialog.close(); void perform(() => editDraft(button.dataset.openDraft), undefined, "skill-edit-error"); });
        // An imported archive is never submitted again from the same result screen.
        submit.type = "button";
        submit.onclick = () => { dialog.close(); if (!result.drafts.length) openSkillUpload({ api, perform, notify, reload, editDraft }); };
        submit.textContent = result.drafts.length ? "完成" : "重新选择文件";
        hint.textContent = "草稿可在资产库中继续编辑";
        dialog.querySelector("footer [data-close]").hidden = true;
      } finally {
        uploading = false;
        if (isActive() && !fileStage.hidden) {
          input.disabled = false;
          selected.querySelectorAll("button").forEach(button => button.disabled = false);
          submit.innerHTML = `上传并检查 ${icon("chevron")}`;
          hint.textContent = "已选择 1 个文件";
        }
      }
    }, submit, "skill-upload-error");
  };
  dialog.showModal();
}
