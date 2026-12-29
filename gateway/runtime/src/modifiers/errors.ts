// Only diagnostics constructed by the host from static strings are safe
// to forward. Parser messages can include source code or parameter values.
export class ModifierDiagnostic extends Error {}

export class ModifierValidationError extends Error {
  constructor(readonly modifierId: string, detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.name = 'ModifierValidationError';
  }
}

// Only the redacted message and rule ID may cross the HTTP boundary. CEL
// diagnostics can include source code or a failed operand.
export class ModifierRuntimeError extends Error {
  constructor(readonly modifierId: string, options?: ErrorOptions, message = 'Modifier evaluation failed') {
    super(message, options);
    this.name = 'ModifierRuntimeError';
  }
}

export class ModifierLimitError extends ModifierRuntimeError {
  constructor(modifierId: string, options?: ErrorOptions) {
    super(modifierId, options, 'Processing limit exceeded');
    this.name = 'ModifierLimitError';
  }
}
