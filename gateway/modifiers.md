# Floway chat modifiers

Open **Playground → Modifiers** with an administrator session. You can also open
**Modifiers** immediately below Playground in the sidebar. The
`Modifier.Manage` permission is reserved for direct administrators. A data-plane
API key cannot manage scripts, even if its owner is an administrator.

## Try a change

1. Choose **Add** on a stage. Select a template or start a custom CEL expression.
   Parameters are strings. The editor shows the expression and its parameters
   together so that changing a limit or a pattern does not require rewriting it.
2. Reorder modifiers within a stage using the handle. Disable a rule to keep it
   in the draft without running it.
3. Use **Run preview** with sample text. The trace shows the input and result
   of each executed rule. The preview models a single non-streaming Responses
   message, echoes the edited text and uses the simulated Decision checkbox.
   It sends no upstream requests and writes no rules.
4. **Save flow** publishes the complete ordered list for the gateway. The change
   applies to subsequent supported requests and new WebSocket turns, including
   requests from ordinary users. A concurrent save returns HTTP 409. Copy any
   edits you wish to keep before reloading the newer version.

A new installation starts with an empty list. There is no model call or CEL
evaluation on that path. To turn a flow off, disable or remove its rules and
save again.

## Execution order

The gateway calls each enabled expression in order within its stage. All
expressions return strings. The string has a different meaning at each stage.

- **Input** transforms each supported text field before the gateway stages
  new history. A rule receives the preceding rule's result. The gateway also
  checks text from referenced history under the current rules. Input operates
  on individual fields, so a regex does not span two different messages.
- **Request review** receives the processed conversation joined with newlines.
  The first nonempty result is a public rejection reason (HTTP 403). An empty
  string lets the next rule run. Put inexpensive local checks before paid
  reviews. Reviews happen before generation failover, so retrying a generation
  does not repeat them. Use a fixed rejection message to avoid echoing input.
- **Response** transforms assistant text on its way to the client, after the
  gateway has handled session persistence. It can return `text` or
  `ctx.restore(text)`, optionally selected by a metadata condition. This keeps
  restoration consistent when the provider splits a placeholder across frames.

These stages apply to OpenAI Chat Completions, OpenAI Responses over HTTP and
WebSocket, Anthropic Messages and Gemini GenerateContent. The Responses compact
endpoint runs input and review only. The Anthropic and Gemini token counters
and local Responses WebSocket warmups run input without paid review. A later
generation reviews the expanded history. Media bytes, opaque provider data,
tool definitions and arbitrary metadata are outside the text projection.
This is not an approval gate for tools that a client executes locally.

## Examples

The [editable templates](contracts/src/modifiers.ts) contain the same
expressions used in preview and in live traffic. Only save expressions you
intend to apply globally.

### Control length

Use this Input expression with a `limit` string parameter such as `4096`.

```cel
compact(text, int(params.limit))
```

The result preserves both ends and inserts an ellipsis within the limit.
This is deterministic shortening by Unicode code points. It does not call a
summarization model. To reject a long conversation instead, add the following
Request review expression and set `limit` and a nonempty `message`.

```cel
size(text) > int(params.limit) ? params.message : ""
```

With both rules enabled, review measures the edited text. For a limit of
`5`, the input `abcdefgh` becomes `ab…gh`.

### Remove or mask sensitive content

For permanent removal use **Replace sensitive text**. Supply an RE2 pattern
such as `PRIVATE-[0-9]+` and a literal replacement such as `[PRIVATE]`.

```cel
replace(text, params.pattern, params.replacement)
```

For information the client should see again, use **Mask with placeholders**.
Set `pattern` and an uppercase `label` such as `EMAIL`. The editor can add
the paired Response rule automatically.

```cel
ctx.mask(text, params.pattern, params.label)
```

```cel
ctx.restore(text)
```

A repeated match with the same label gets the same placeholder within one
turn. Only the current turn's map can restore it. A placeholder from an older
turn can remain visible. Restoration excludes tool arguments, reasoning,
errors and stored history. Use permanent removal for secrets that must not be
returned to the client. Put it before reversible masking, and check that
subsequent edits preserve the placeholders.

### Reject by keyword

The keyword template checks for an exact substring. To check multiple words
without regard to ASCII case, use a bounded literal list in Request review.

```cel
["confidential", "internal only"].exists(word, text.lowerAscii().contains(word)) ? "Restricted content" : ""
```

### Review with a Decision model

Choose or enter the public ID of a Decision model, a yes/no question and a
rejection message. Phrase the question so **yes** means reject.

```cel
ctx.decision(params.model, text, params.question) ? params.message : ""
```

A live review sends the edited text to the selected review model. It uses
the caller's model access, API key restrictions and metering. It makes a
single named choice with `yes` and `no` answers through the existing Decision
pipeline. Up to one model call is permitted in each expression, outside list
iteration. Each enabled review may incur a separate charge. An inaccessible
model, invalid response or timeout stops the request with HTTP 502. The
review timeout is 15 seconds including retries. The preview does not verify
model access or availability.

## CEL reference

The variables are `text`, `model`, `protocol`, `role`, `stream`, `params` and
the host receiver `ctx`. For example, to restrict an edit to user messages,
use `role == "user" ? compact(text, 1024) : text`. The role is the field's
role on input, `user` for aggregated review and `assistant` for output.

Generation protocols are `openaiChatCompletions`, `openaiResponses`,
`anthropicMessages` and `geminiGenerateContent`. Counting uses
`anthropicMessagesCountTokens` and `geminiGenerateContentCountTokens`.

The supported subset includes comparisons, boolean operators, conditionals,
`size`, `int`, `string`, `contains`, `startsWith`, `endsWith`, `trim`,
`lowerAscii`, `upperAscii` and single-level `exists`, `exists_one` and `all`
over literal lists. The editor checks syntax and types when previewing or
saving. It does not execute arbitrary JavaScript, network requests or database
queries. Models, review questions and regex patterns are literals or named
parameters. Regex replacements are literal strings.

## Limits and storage

- The complete flow has at most 64 rules, 256 KiB of serialized configuration
  and 8192 characters per expression. Preview text is limited to 16384 UTF-16
  code units.
- Enabling an Input rule disables request dumps and temporary offload for
  covered requests. The gateway parses the request in memory and rejects
  bodies over 8 MiB. The processed text budget is 2,097,152 UTF-16 code units.
  Exceeding a processing limit before response commitment returns HTTP 413.
- Each regex allows at most 512 characters, 16 groups and 4096 matches per
  operation. A reversible map holds at most 512 unique matches totaling 32768
  UTF-16 code units. Labels begin with an uppercase ASCII letter and contain
  at most 24 uppercase letters, digits or underscores.
- The database holds the script list and revision. Parameters are part of that
  configuration, so do not put credentials in them. The private mapping stays
  in memory and is discarded after the request or WebSocket turn. Enabling
  a rule does not rewrite existing database records or old dumps.
- The control plane exposes `GET /api/modifiers`, `PUT /api/modifiers` and
  `POST /api/modifiers/preview`. Save the revision returned by GET along with
  the modified list. The preview accepts the draft list, sample text, model ID
  and simulated Decision flag.
