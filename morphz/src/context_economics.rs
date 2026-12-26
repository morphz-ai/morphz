//! Cost facts and counterfactual diagnostics. Nothing here owns an execution
//! control, an EventStore, a model client, or the Agent's working set.
use crate::config::{ModelUsagePrice, UsagePricingConfig};
use crate::llm::ModelUsage;
use serde::{Deserialize, Serialize};
mod ledger;
mod shadow;
#[cfg(test)]
mod tests;
pub use ledger::{CostReport, Phase, ShadowCounts, Subtotal, TaskCosts};
pub use shadow::{
    Advice, Calibration, Decision, DeltaReason, Estimate, FinalBudget, History,
    MaintenanceAssignment, MaintenanceSpace, PeerExposure, Segment, View,
};
pub(crate) use shadow::{Monitor, Ticket};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RateCard {
    /// A quota unit is deliberately distinct from currency.
    pub quota_unit: Option<String>,
    /// Inclusive lower bound in input tokens. Each selected row prices the
    /// *whole request*, not the aggregate of the turn and not marginal blocks.
    pub tiers: Vec<Tier>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tier {
    pub from_input: u64,
    pub price: ModelUsagePrice,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Unit {
    Currency(String),
    Quota(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Charge {
    pub unit: Unit,
    pub version: String,
    pub from_input: u64,
    /// Snapshot, not a pointer to a mutable catalog. Recompute with verify().
    pub rates: ModelUsagePrice,
    pub amount: f64,
}

impl Charge {
    pub fn verify(&self, usage: &ModelUsage) -> bool {
        let Some(t) = Tokens::checked(usage) else {
            return false;
        };
        let (Unit::Currency(label) | Unit::Quota(label)) = &self.unit;
        self.from_input <= t.input
            && !label.trim().is_empty()
            && label.len() <= 64
            && (usage.cached_input_tokens.is_some()
                || usage.uncached_input_tokens.is_some()
                || t.input == t.write
                || self.rates.cached_input_per_million == self.rates.input_per_million)
            && self.version == self.rates.version
            && !self.version.trim().is_empty()
            && self.version.len() <= 128
            && t.cost(&self.rates)
                .is_some_and(|n| (n - self.amount).abs() <= n.abs() * 1e-12)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Tokens {
    pub input: u64,
    pub ordinary: u64,
    pub read: u64,
    pub write: u64,
    pub output: u64,
}

impl Tokens {
    fn cost(&self, p: &ModelUsagePrice) -> Option<f64> {
        let amount = line(self.ordinary, p.input_per_million)?
            + line(self.read, p.cached_input_per_million)?
            + line(self.write, p.cache_write_input_per_million)?
            + line(self.output, p.output_per_million)?;
        amount.is_finite().then_some(amount)
    }
    pub fn checked(usage: &ModelUsage) -> Option<Self> {
        let input = usage.input_tokens?;
        let output = usage.output_tokens?;
        let write = usage.cache_write_input_tokens.unwrap_or_default();
        let read = match (usage.cached_input_tokens, usage.uncached_input_tokens) {
            (Some(read), _) => read,
            (None, Some(ordinary)) => input.checked_sub(ordinary)?.checked_sub(write)?,
            (None, None) => 0,
        };
        let ordinary = input.checked_sub(read)?.checked_sub(write)?;
        if usage.uncached_input_tokens.is_some_and(|n| n != ordinary)
            || usage.reasoning_tokens.is_some_and(|n| n > output)
        {
            return None;
        }
        Some(Self {
            input,
            ordinary,
            read,
            write,
            output,
        })
    }
}

fn line(n: u64, price: Option<f64>) -> Option<f64> {
    if n == 0 {
        return Some(0.0);
    }
    let v = n as f64 * price.filter(|p| p.is_finite() && *p >= 0.0)? / 1_000_000.0;
    v.is_finite().then_some(v)
}

impl UsagePricingConfig {
    pub fn charge(&self, provider: &str, model: &str, usage: &ModelUsage) -> Option<Charge> {
        let t = Tokens::checked(usage)?;
        let unknown_read = t.input > t.write
            && usage.cached_input_tokens.is_none()
            && usage.uncached_input_tokens.is_none();
        if unknown_read {
            let (_, _, price) = self.rates(provider, model, t.input)?;
            // Only a flat tariff is unambiguous when cache attribution is absent.
            if price.cached_input_per_million != price.input_per_million {
                return None;
            }
        }
        self.quote(provider, model, t)
    }

    fn rates(
        &self,
        provider: &str,
        model: &str,
        input: u64,
    ) -> Option<(Unit, u64, &ModelUsagePrice)> {
        let currency = || Unit::Currency(self.currency.clone());
        let (unit, from_input, p) =
            if let Some(card) = self.providers.get(provider).and_then(|m| m.get(model)) {
                if card.tiers.len() > 64
                    || !card
                        .tiers
                        .windows(2)
                        .all(|w| w[0].from_input < w[1].from_input)
                {
                    return None;
                }
                let tier = card.tiers.iter().rev().find(|r| r.from_input <= input)?;
                (
                    card.quota_unit
                        .clone()
                        .map(Unit::Quota)
                        .unwrap_or_else(currency),
                    tier.from_input,
                    &tier.price,
                )
            } else {
                (currency(), 0, self.models.get(model)?)
            };
        let (Unit::Currency(label) | Unit::Quota(label)) = &unit;
        if model.trim().is_empty()
            || label.trim().is_empty()
            || label.len() > 64
            || p.version.trim().is_empty()
            || p.version.len() > 128
        {
            return None;
        }
        Some((unit, from_input, p))
    }
    fn quote(&self, provider: &str, model: &str, t: Tokens) -> Option<Charge> {
        let (unit, from_input, p) = self.rates(provider, model, t.input)?;
        Some(Charge {
            unit,
            version: p.version.clone(),
            from_input,
            rates: p.clone(),
            amount: t.cost(p)?,
        })
    }
}
