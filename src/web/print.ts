/**
 * The print path of ADR 0001: the converted PDF in an off-screen frame from a blob: URL, printed by the browser's own
 * PDF viewer. The frame keeps a normal size, because some viewers render nothing without layout.
 */

export class Sheet {
  readonly url: string;
  readonly #frame: HTMLIFrameElement;

  constructor(pdf: Uint8Array<ArrayBuffer>, title: string) {
    this.url = URL.createObjectURL(
      new Blob([pdf], { type: "application/pdf" }),
    );
    this.#frame = document.createElement("iframe");
    this.#frame.className = "sheet";
    this.#frame.title = title;
    this.#frame.tabIndex = -1;
    this.#frame.setAttribute("aria-hidden", "true");
    this.#frame.src = this.url;
    document.body.append(this.#frame);
  }

  /**
   * Opens the print dialog of the frame; call it inside the click handler. Returns false when the browser refused,
   * after it opened the PDF in a new tab, where the operator prints from the viewer.
   */
  print(): boolean {
    try {
      const view = this.#frame.contentWindow;
      if (view === null) throw new Error("the print frame has no window");
      view.focus();
      view.print();
      return true;
    } catch {
      this.open();
      return false;
    }
  }

  /** Shows the PDF in a new tab. */
  open(): void {
    window.open(this.url, "_blank", "noopener");
  }

  /** Removes the frame and frees the PDF. */
  close(): void {
    this.#frame.remove();
    URL.revokeObjectURL(this.url);
  }
}
