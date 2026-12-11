export interface Commit {
  sha: string;
  time: number;
  author: string;
  subject: string;
}

class HistoryState {
  commits = $state<Commit[]>([]);
  at = $state(-1);
  target = $state(-1);

  get shown(): Commit | null {
    return this.at >= 0 ? (this.commits[this.at] ?? null) : null;
  }
}

export const history = new HistoryState();
