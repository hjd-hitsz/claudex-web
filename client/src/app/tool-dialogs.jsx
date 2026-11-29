import {
  matchingSkills,
  projectSkillChoices,
} from "../domain/skill-suggestions.js";
import React, { useState, useEffect } from "react";

import { Search, Plus, Sparkles } from "lucide-react";
import {
  useStore,
  set,
  setDraft,
  get,
  report,
  notice,
  addAttachment,
  uid,
  loadSkills,
} from "../store.js";
import { Empty } from "../ui/primitives.jsx";
export function SkillsDialog() {
  const s = useStore(),
    [q, query] = useState("");
  const skills = matchingSkills(projectSkillChoices(s), q);
  const agy = s.backendId === "agy";
  const error =
    agy &&
    s.skillsContext?.cwd === s.cwd &&
    s.skillsContext?.threadId === s.current?.id &&
    s.skillsError;
  useEffect(() => {
    loadSkills().catch(report);
  }, [s.cwd]);
  return (
    <>
      <label className="panel-search">
        <Search size={15} />
        <input
          data-dialog-focus
          value={q}
          placeholder={agy ? "搜索项目技能" : "搜索已安装技能"}
          onChange={(e) => query(e.target.value)}
        />
      </label>
      <div className="catalog-list">
        {error && (
          <p className="inline-error" role="alert">
            {error}
            {s.skillsStale ? "。当前显示上次读取的技能。" : ""}
          </p>
        )}
        {skills.map((skill) => (
          <button
            className="catalog-card"
            key={skill.path || skill.name}
            onClick={() => {
              if (skill.native) {
                setDraft(`/${skill.name} ${get().draft}`);
                set({ modal: null });
                return;
              }
              addAttachment({
                id: uid(),
                name: skill.name,
                input: { type: "skill", name: skill.name, path: skill.path },
              });
              set({ modal: null });
              notice("技能已加入下一条消息");
            }}
          >
            <div className="catalog-icon">
              <Sparkles size={21} />
            </div>
            <div>
              <strong>{skill.interface?.displayName || skill.name}</strong>
              <p>
                {skill.interface?.shortDescription ||
                  skill.shortDescription ||
                  skill.description}
              </p>
            </div>
            <Plus size={16} />
          </button>
        ))}
        {!skills.length && !error && (
          <Empty
            icon={Sparkles}
            title={
              q
                ? "没有匹配的技能"
                : agy
                  ? "当前项目没有可用技能"
                  : "此目录没有可用技能"
            }
          />
        )}
      </div>
    </>
  );
}
export { PluginsDialog } from "./plugins-dialog.jsx";
