/**
 * Shell state that pages can update: after the first job is created (or the last deleted) the
 * editor calls `refreshJobs`, so the Setup checklist hides (or returns) without a reload. The
 * Setup page calls it too once its own job list has jobs (the shell's check may have failed).
 */
import { createContext, useContext } from "react";

export interface AppState {
  refreshJobs: () => void;
}

export const AppContext = createContext<AppState>({ refreshJobs: () => {} });

export const useAppState = (): AppState => useContext(AppContext);
