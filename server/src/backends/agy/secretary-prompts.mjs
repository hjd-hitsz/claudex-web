import { readPromptSections } from "../../prompts.mjs";

export const defaultSecretaryRole =
  readPromptSections("secretary/secretary.md")("role") + "\n";
