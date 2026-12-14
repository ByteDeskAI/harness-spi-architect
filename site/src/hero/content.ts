import type { Story } from './story';

export const product = {
  "name": "Harness SPI Architect",
  "logo": "/identity/logo.svg",
  "harness": "Codex",
  "headline": [
    "Change providers.",
    "Keep the contract."
  ],
  "intro": "Trace a dependency to the code that calls it. Define the interface and compare a replacement before switching.",
  "primary": {
    "label": "Install",
    "href": "#install"
  },
  "secondary": {
    "label": "Read docs",
    "href": "/docs"
  }
} as const;

export const stories = [
  {
    "key": "a",
    "index": 0,
    "title": "A knot in checkout",
    "summary": "Checkout previews an import through the pricing port.",
    "cues": [
      {
        "at": 0,
        "speaker": "Codex",
        "text": "What calls our old pricing function?"
      },
      {
        "at": 2,
        "speaker": "Claude",
        "text": "Checkout does. You’ve got my desk, too."
      },
      {
        "at": 4.5,
        "speaker": "Architect",
        "text": "The quote call imports legacy.mts."
      },
      {
        "at": 8.6,
        "speaker": "Dev",
        "text": "Preview the new import. Leave the code alone."
      },
      {
        "at": 12,
        "speaker": "Architect",
        "text": "Line 1 would point to pricing/port.mts."
      }
    ],
    "dialogue": [
      "What still calls the old pricing function?",
      "Checkout imports quote directly from legacy.mts.",
      "Can you preview the new import without editing any files?",
      "The first line would import quote through the new pricing port."
    ]
  },
  {
    "key": "b",
    "index": 1,
    "title": "Check the change",
    "summary": "Two pricing providers quote zero, two and six units.",
    "cues": [
      {
        "at": 0,
        "speaker": "Dev",
        "text": "Will our replacement charge the same?"
      },
      {
        "at": 2.6,
        "speaker": "Baseline",
        "text": "Two units cost 250 cents."
      },
      {
        "at": 4.9,
        "speaker": "Architect",
        "text": "Run the same fixture on the candidate."
      },
      {
        "at": 7.1,
        "speaker": "Candidate",
        "text": "Also 250 cents."
      },
      {
        "at": 10,
        "speaker": "Dev",
        "text": "Zero and six match too. All three agree!"
      }
    ],
    "dialogue": [
      "Do both pricing providers quote the same amount for two units?",
      "Yes. Both quote 250 cents for two units.",
      "What about zero and six units?",
      "Both quote zero for an empty order and 750 cents for six units."
    ]
  },
  {
    "key": "c",
    "index": 2,
    "title": "Wind it back",
    "summary": "Rollback restores the import from legacy.mts.",
    "cues": [
      {
        "at": 0,
        "speaker": "Codex",
        "text": "Can we undo this demo migration?"
      },
      {
        "at": 1.6,
        "speaker": "Dev",
        "text": "I reviewed the plan. Apply its ID."
      },
      {
        "at": 4.6,
        "speaker": "Architect",
        "text": "Checkout now imports the guarded port."
      },
      {
        "at": 8,
        "speaker": "Dev",
        "text": "No further edits. Roll it back."
      },
      {
        "at": 11.7,
        "speaker": "Architect",
        "text": "Checkout imports legacy.mts again."
      }
    ],
    "dialogue": [
      "Is my demo checkout still using the new pricing port?",
      "Yes. The first line imports quote through the pricing port.",
      "Can you undo the migration in the demo checkout?",
      "Checkout imports from legacy.mts again. The original file matches byte for byte."
    ]
  }
] as const satisfies readonly [Story, Story, Story];
