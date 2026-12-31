export type Frequency = "once" | "daily" | "weekdays" | "weekly";
export interface Timing { frequency: Frequency; date: string; time: string; zone: string }
export interface ScheduleTarget { agentId: string; delivery: string; agentName: string }
export interface Schedule extends Timing, ScheduleTarget {
  id: string; title: string; message: string; nextAt: number | null;
}
export interface ScheduleRun {
  id: string; scheduleId: string; title: string; agentName: string; due: number; ended: number | null;
  status: "running" | "complete" | "failed" | "cancelled" | "interrupted" | "missed";
  result: string; read: boolean;
}
export interface ScheduleSummary { unread: number; latest: string | null }
export interface ScheduleView extends ScheduleSummary {
  agents: ScheduleTarget[]; schedules: Schedule[]; runs: ScheduleRun[];
}
