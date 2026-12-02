// client-solid/components/IconButton.tsx — ONE icon button, fixed everywhere.
//
// Owns geometry as well as the shared active/aria contract. Callers select a
// size; neither their context nor an SVG's width attribute sizes the control.
// CSS owns the palette for each role independently of the geometry skin.
// The click stops propagation and executes onAction.

export function IconButton(props) {
  return (
    <button
      type="button"
      id={props.id}
      disabled={props.disabled}
      ref={props.buttonRef}
      class={(props.viewer ? "viewer-btn " : props.chrome ? "chrome-icon " : "votebtn ") + (props.variant ?? "") + (props.active ? " on" : "") + ` icon-button control-size-${props.size ?? (props.viewer ? "viewer" : "sm")}` + (props.class ? ` ${props.class}` : "")}
      title={props.title}
      data-view={props["data-view"]}
      aria-label={props["aria-label"] ?? props.title}
      aria-pressed={props.active === undefined ? undefined : !!props.active}
      aria-expanded={props.expanded}
      aria-controls={props.controls}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      onClick={(e) => { e.stopPropagation(); props.onAction(e); }}
      innerHTML={props.icon}
    />
  );
}
