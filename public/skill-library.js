import { libraryElements } from "./library-elements.js";

const endpoint = "/api/skill-library";
const builtInSources = new Set(["codex", "claude", "user-agents", "project-agents", "codex-installed"]);

export async function readSkillLibrary() {
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error("Could not load the skill library.");
  return response.json();
}

export function configureSkillLibrary({ send, onUpdate, onRefresh }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $("skillLibraryDialog");
  const settingsForm = $("skillLibrarySettings");
  const conflictForm = $("skillLibraryConflicts");
  const createSection = $("createSkillSection");
  const createForm = $("createLibrarySkill");
  const sourceList = $("skillLibrarySources");
  const localList = $("localSkillVisibility");
  const conflictList = $("skillConflictList");
  const exclusions = $("skillImportExclusions");
  const message = $("skillLibraryMessage");
  const controls = [
    $("skillLibraryControls"),
    $("skillConflictControls"),
    $("createSkillControls"),
  ];
  let conflicts = [];
  let sourceLabels = new Map();
  let unlistedHidden = [];

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function checkbox(name, text, checked) {
    const label = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.name = name;
    input.checked = checked;
    label.append(input, " " + text);
    return label;
  }

  function addSource(source) {
    const row = element("div");
    row.className = "skill-library-source";
    row.dataset.id = source.id;
    row.dataset.label = source.label;
    row.append(checkbox("enabled", builtInSources.has(source.id) ? source.label : "Enable folder", source.enabled));
    if (builtInSources.has(source.id)) {
      if (source.path) row.append(element("small", source.path));
    } else {
      for (const [name, label] of [["label", "Folder label"], ["path", "Folder path"]]) {
        const field = element("label", label);
        const input = element("input");
        input.type = "text";
        input.name = name;
        input.value = source[name] ?? "";
        input.required = true;
        field.append(input);
        row.append(field);
      }
      const remove = element("button", "Remove folder");
      remove.type = "button";
      remove.onclick = () => {
        row.remove();
        $("addSkillSource").focus();
      };
      row.append(remove);
    }
    sourceList.append(row);
    return row;
  }

  function localRows(skills, hiddenIds) {
    localList.replaceChildren();
    const hidden = new Set(hiddenIds);
    const listed = new Set(skills.map(({ id }) => id));
    unlistedHidden = [...hidden].filter((id) => !listed.has(id));
    if (!skills.length) localList.append(element("p", "The library is empty."));
    for (const { id, origin, toolAccess } of [...skills].sort((a, b) => a.id.localeCompare(b.id))) {
      const row = element("div");
      row.className = "skill-library-local";
      const detail = element("span");
      const name = element("strong", id);
      detail.append(name);
      const notes = [origin, toolAccess && "Tool access"].filter(Boolean);
      if (notes.length) detail.append(element("small", notes.join(" · ")));
      const show = checkbox("visibleSkill", "Show in menu", !hidden.has(id));
      const input = show.querySelector("input");
      input.value = id;
      input.setAttribute("aria-label", "Show " + id + " in menu");
      row.append(detail, show);
      localList.append(row);
    }
  }

  function renderSettings(settings) {
    sourceLabels = new Map(settings.sources.map(({ id, label }) => [id, label]));
    sourceList.replaceChildren();
    settings.sources.forEach(addSource);
    exclusions.value = settings.excluded.join("\n");
    localRows(settings.skills, settings.hidden);
    $("elementVisibility").replaceChildren(...Object.entries(libraryElements).map(([id, name]) => {
      const row = element("div");
      row.className = "skill-library-local";
      const show = checkbox("visibleElement", "Show in menu", !settings.hiddenElements?.includes(id));
      const input = show.querySelector("input");
      input.value = id;
      input.setAttribute("aria-label", "Show " + name + " in Elements");
      row.append(element("strong", name), show);
      return row;
    }));
    settingsForm.hidden = false;
    createSection.hidden = false;
    onUpdate(settings);
  }

  function hiddenSkills() {
    const unchecked = localList.querySelectorAll('input[name="visibleSkill"]:not(:checked)');
    return [...unlistedHidden, ...Array.from(unchecked, ({ value }) => value)];
  }

  function settingsChanges() {
    return {
      sources: [...sourceList.children].map((row) => {
        const path = row.querySelector('[name="path"]');
        const source = {
          id: row.dataset.id,
          label: row.querySelector('[name="label"]')?.value.trim() ?? row.dataset.label,
          enabled: row.querySelector('[name="enabled"]').checked,
        };
        if (path) source.path = path.value.trim();
        return source;
      }),
      hidden: hiddenSkills(),
      hiddenElements: Array.from($("elementVisibility").querySelectorAll("input:not(:checked)"), input => input.value),
      excluded: exclusions.value.split(/\r?\n/).map((id) => id.trim()).filter(Boolean),
    };
  }

  function renderConflicts(items) {
    conflicts = items;
    conflictList.replaceChildren();
    for (const { id, source, sourcePath, token, reason } of conflicts) {
      const row = element("div");
      row.className = "skill-library-conflict";
      const label = element("label", id + " · " + (sourceLabels.get(source) ?? source));
      const select = element("select");
      select.name = token;
      select.required = true;
      select.add(new Option("Choose what to keep", ""));
      select.add(new Option("Keep local copy", "keep"));
      select.add(new Option("Replace with source copy", "replace"));
      label.append(select);
      row.append(label);
      if (sourcePath) row.append(element("small", sourcePath));
      row.append(element("p", reason));
      conflictList.append(row);
    }
    conflictForm.hidden = !conflicts.length;
  }

  async function whileBusy(text, action) {
    for (const fieldset of controls) fieldset.disabled = true;
    message.textContent = text;
    try {
      await action();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      for (const fieldset of controls) fieldset.disabled = false;
    }
  }

  async function refresh(resolutions = {}) {
    const result = await send(endpoint + "/refresh", { resolutions });
    renderSettings(await readSkillLibrary());
    renderConflicts(result.conflicts);
    await onRefresh();
    message.textContent = `Imported ${result.imported.length}, updated ${result.updated.length}, unchanged ${result.unchanged.length}.`;
    if (conflicts.length) {
      message.append(" Review the import conflicts below.");
      conflictList.querySelector("select")?.scrollIntoView({ block: "nearest" });
    }
    if (result.warnings.length) {
      const warnings = element("ul");
      for (const warning of result.warnings) warnings.append(element("li", warning));
      message.append(warnings);
    }
  }

  $("openSkillLibrary").onclick = () => {
    dialog.showModal();
    if (controls[0].disabled) return;
    settingsForm.hidden = true;
    createSection.hidden = true;
    whileBusy("Loading skill library…", async () => {
      renderSettings(await readSkillLibrary());
      message.textContent = "";
    });
  };
  $("closeSkillLibrary").onclick = () => dialog.close();
  $("addSkillSource").onclick = () => {
    const row = addSource({ id: "custom-" + crypto.randomUUID(), label: "", enabled: true });
    row.querySelector('[name="label"]').focus();
  };
  settingsForm.onsubmit = (event) => {
    event.preventDefault();
    const shouldRefresh = event.submitter === $("refreshSkillLibrary");
    const changes = settingsChanges();
    whileBusy(shouldRefresh ? "Refreshing skill library…" : "Saving skill library settings…", async () => {
      const settings = await send(endpoint + "/settings", changes);
      renderSettings(settings);
      renderConflicts([]);
      if (shouldRefresh) await refresh();
      else message.textContent = "Skill library settings saved.";
    });
  };
  conflictForm.onsubmit = (event) => {
    event.preventDefault();
    const resolutions = Object.fromEntries(new FormData(conflictForm));
    whileBusy("Applying import choices…", () => refresh(resolutions));
  };
  createForm.onsubmit = (event) => {
    event.preventDefault();
    const { id, description, instructions, toolAccess } = Object.fromEntries(new FormData(createForm));
    whileBusy("Creating skill…", async () => {
      const pendingHidden = hiddenSkills();
      const created = await send(endpoint + "/create", {
        id: id.trim(),
        description: description.trim(),
        instructions,
        toolAccess: Boolean(toolAccess),
      });
      createForm.reset();
      const settings = await readSkillLibrary();
      localRows(settings.skills, pendingHidden);
      onUpdate(settings);
      message.textContent = `Created “${created.id}”.`;
    });
  };
}
