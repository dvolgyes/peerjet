/** The element with `id`, of the type `type`; a missing element or another type is a defect of the page. */
export function byId<T extends Element>(
  id: string,
  type: abstract new () => T,
): T;
export function byId(id: string): HTMLElement;
export function byId(
  id: string,
  type: abstract new () => Element = HTMLElement,
): Element {
  const found = document.getElementById(id);
  if (!(found instanceof type))
    throw new Error(`The page has no ${type.name} #${id}`);
  return found;
}

/** A new element with a class and a text. */
export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  name = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  if (name !== "") made.className = name;
  if (text !== "") made.textContent = text;
  return made;
}

/** A button with a text that calls `act` on a click. */
export function button(
  text: string,
  act: () => void,
  name = "",
): HTMLButtonElement {
  const made = make("button", name, text);
  made.type = "button";
  made.addEventListener("click", act);
  return made;
}
