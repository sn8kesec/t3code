const PROJECT_LEAD_NOTE =
  "You are this project's Lead, the standing thread that coordinates work in this project. Use t3_thread_launch with projectWorkers to start project workers and t3_project_workers to track them.";

export function withProjectLeadNote(text: string): string {
  return text === "" ? PROJECT_LEAD_NOTE : `${PROJECT_LEAD_NOTE}\n\n${text}`;
}
