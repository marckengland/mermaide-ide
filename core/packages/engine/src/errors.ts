/** Expected failures the engine reports as values. The server maps each kind to an HTTP status. */
export type EngineError =
  | { readonly kind: "invalid_input"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "busy"; readonly message: string }
  | { readonly kind: "unavailable"; readonly message: string }
  | { readonly kind: "storage"; readonly message: string }
  /** The OS keychain is locked: the user has to unlock it. */
  | { readonly kind: "locked"; readonly message: string };
