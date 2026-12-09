/**
 * The diagnostic consultant's wire types.
 *
 * Shared by the Worker (which validates the model's reply and applies a fix) and the dock
 * (which renders the findings and the Apply buttons). Keep the union closed: a model that
 * invents a fix kind must not become an endpoint the client is willing to call.
 */

export type DiagnoseConfidence = 'high' | 'medium' | 'low';

export interface DiagnoseFinding {
  claim: string;
  /** A file-like citation the reader can check: a fact, event, summary, seq or setting. */
  evidence: string;
  confidence?: DiagnoseConfidence;
}

export type ScenePatchField =
  | 'responseLength'
  | 'dialogueFrequency'
  | 'density'
  | 'momentum'
  | 'proseGuard'
  | 'memoryMode';

export type DiagnoseFix =
  | {
      kind: 'fact.add';
      text: string;
      pinned?: boolean;
      label: string;
      detail?: string;
    }
  | {
      kind: 'fact.delete';
      id: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'fact.supersede';
      id: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'fact.pin';
      id: string;
      pinned: boolean;
      label: string;
      detail?: string;
    }
  | {
      kind: 'rule.add';
      text: string;
      terms: string[];
      label: string;
      detail?: string;
    }
  | {
      kind: 'rule.delete';
      id: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'summary.delete';
      id: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'summary.edit';
      id: string;
      content: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'proseBan.add';
      phrase: string;
      label: string;
      detail?: string;
    }
  | {
      kind: 'scene.patch';
      field: ScenePatchField;
      /** A number for responseLength (the paragraph ceiling), a string otherwise. */
      value: string | number;
      label: string;
      detail?: string;
    };

export interface DiagnoseTurn {
  /** The readable diagnosis. Streamed first, like the advise consultant's `say`. */
  say: string;
  findings: DiagnoseFinding[];
  /** Concrete changes the reader can approve. The model never applies them itself. */
  fixes: DiagnoseFix[];
}

export const SCENE_PATCH_FIELDS: readonly ScenePatchField[] = [
  'responseLength',
  'dialogueFrequency',
  'density',
  'momentum',
  'proseGuard',
  'memoryMode',
];
