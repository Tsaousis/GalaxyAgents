import type { GpuPayload } from "../shared/protocol";

export interface PictureJob {
  key: string;
  body: { kind: string; payload: unknown };
}

export interface PictureView {
  name: string;
  width: number;
  height: number;
  msl: string;
  params: number[];
  timeSlot: number;
}

export const pictureTimeSlot = 15;
export const pictureParamSlots = 16;

const imageKey = /^img:(.+):(\d+)x(\d+):(\d+),(\d+),(\d+),(\d+)$/;

export function taskPicture(jobs: readonly PictureJob[]): PictureView | null {
  for (let index = jobs.length - 1; index >= 0; index--) {
    const job = jobs[index]!;
    if (job.body.kind !== "gpu") continue;
    const match = imageKey.exec(job.key);
    if (!match) continue;
    const payload = job.body.payload as GpuPayload;
    const width = Number(match[2]);
    const height = Number(match[3]);
    if (!(width > 0 && height > 0)) continue;
    if (typeof payload?.msl !== "string" || payload.msl.length === 0) continue;
    if (!Array.isArray(payload.params) || payload.params.length !== pictureParamSlots) continue;
    if (payload.params[3] !== width || payload.params[4] !== height) continue;
    const params = payload.params.map((value) => Number(value) >>> 0);
    params[0] = width * height;
    params[1] = 0;
    params[5] = 0;
    params[6] = 0;
    params[7] = width;
    return { name: match[1]!, width, height, msl: payload.msl, params, timeSlot: pictureTimeSlot };
  }
  return null;
}
