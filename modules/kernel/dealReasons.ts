export type Category = "product" | "price" | "sales_experience" | "competition" | "timing" | "relationship" | "security" | "other";
export type Reason = { code: string; label: string; category: Category; applies: "both" | "win" | "loss"; description: string };

/**
 * Canon's reasons for winning or losing a deal, the one list. Marking a deal lost offers these until a module provides
 * its own (interfaces.ts `dealReasons.v1`), and Win-loss starts its editable list from them.
 */
export const DEFAULT_REASONS: readonly Reason[] = [
  { code: "product_fit", label: "Product fit", category: "product", applies: "both", description: "How well the product did the job the buyer bought it for." },
  { code: "missing_capability", label: "Missing capability", category: "product", applies: "loss", description: "Something the buyer needed that the product doesn't do." },
  { code: "integrations", label: "Integrations", category: "product", applies: "both", description: "How it connects to the systems the buyer already runs." },
  { code: "ease_of_use", label: "Ease of use", category: "product", applies: "both", description: "How easy the buyer found it to learn and use." },
  { code: "price", label: "Price", category: "price", applies: "both", description: "The price itself, against the budget or a competitor's." },
  { code: "packaging_terms", label: "Packaging and terms", category: "price", applies: "both", description: "Editions, seats, contract length and terms." },
  { code: "roi_case", label: "ROI case", category: "price", applies: "both", description: "Whether the return justified the spend." },
  { code: "sales_experience", label: "Sales experience", category: "sales_experience", applies: "both", description: "How the buyer found working with the sales team." },
  { code: "champion", label: "Champion strength", category: "relationship", applies: "both", description: "Whether someone inside sold it for us." },
  { code: "competitor_relationship", label: "Competitor relationship", category: "competition", applies: "loss", description: "A competitor's ties to the buyer." },
  { code: "incumbent", label: "Incumbent or status quo", category: "competition", applies: "loss", description: "The buyer kept what they had." },
  { code: "no_decision", label: "No decision or timing", category: "timing", applies: "loss", description: "The buyer didn't decide, or not now." },
  { code: "budget_cut", label: "Budget cut", category: "timing", applies: "loss", description: "The money went away." },
  { code: "security", label: "Security and compliance", category: "security", applies: "both", description: "Security review, compliance and data residency." },
  { code: "implementation_risk", label: "Implementation risk", category: "product", applies: "both", description: "The effort and risk of rolling it out." },
];

/** The labels of the reasons that can explain a loss. */
export const lossLabels = (reasons: ReadonlyArray<{ label: unknown; applies: unknown }>): string[] =>
  reasons.flatMap((r) => (typeof r.label === "string" && (r.applies === "loss" || r.applies === "both") ? [r.label] : []));
