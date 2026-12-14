import type { JobSettings } from "../ipp/template.js";

/** A supported media size in hundredths of millimetres. */
export interface Media {
  key: string;
  x: number;
  y: number;
}

/** ISO A4, the media of the station page. */
export const a4: Media = { key: "iso_a4_210x297mm", x: 21000, y: 29700 };

export const mediaList: readonly Media[] = [
  a4,
  { key: "na_letter_8.5x11in", x: 21590, y: 27940 }, // gitleaks:allow
];

/** The job settings that apply when a request sets nothing else. */
export const defaults = {
  copies: 1,
  margin: 0,
  color: "color",
  collate: true,
  sides: "one-sided",
  scaling: "auto",
  fidelity: false,
} satisfies Partial<JobSettings>;
