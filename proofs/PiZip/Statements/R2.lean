import Mathlib.Data.Real.Sqrt
import Mathlib.Analysis.SpecialFunctions.Log.Basic

/-!
Round-2 / v0.6 formal statements (extension beyond frozen R1.lean):
  * T6_i_suffix_dominance      : Prefix-Suffix rewrite cost K(T_suf) <= K(A) for untouched prefix x_min >= 0.
  * T6_ii_topkis_mp            : Unconditional Topkis monotonicity (MP) of Prefix-Suffix Theorem 1B over any
                                 fixed feasible family F with arbitrary non-negative recall risk penalty C(F) >= 0.
  * T6_iii_quantum_floor       : Conservative KV-cache block quantum floor U_q <= U preserves paying soundness.
  * T7_i_competing_risks_sign  : Active-burst competing-risks EOQ strictly lowers optimal fold threshold
                                 D*_CR < D*_fluid (refuting the discount-rate heuristic that folds later).
  * T7_ii_catoni_influence     : Catoni odd logarithmic influence psi(u) satisfies oddness and |psi(u)| <= |u|.
-/

namespace PiZip

/-- Rewrite cost K(T) for warm probability P, prices w >= r, removed tokens D = B - A, rewrite base T and call cost. -/
def rewriteK (r w P D T call : ℝ) : ℝ :=
  (w - r) * (P * T - (1 - P) * D) + call

/-- T6(i): Preserving an untouched cached prefix x_min >= 0 reduces the rewrite base from A to T_suf = A - x_min <= A,
    strictly lowering K when P > 0, w > r, and x_min > 0, and expanding the paying region. -/
def T6_i_suffix_dominance : Prop :=
  ∀ (r w P D A x_min call : ℝ),
    r < w → 0 ≤ P → 0 ≤ x_min → x_min ≤ A →
      rewriteK r w P D (A - x_min) call ≤ rewriteK r w P D A call ∧
      (0 < P → 0 < x_min → rewriteK r w P D (A - x_min) call < rewriteK r w P D A call)

/-- T6(ii): Unconditional Topkis comparative statics (MP monotonicity) for Prefix-Suffix Partition Theorem 1B.
    For any fixed P-independent feasible family and any strictly increasing benefit U_tilde(D) with non-negative
    warm penalty G(F) = (w - r)(B - x_min(F)) + C(F) >= 0, any optimal choice F1 at P1 and F2 at P2 with
    0 <= P1 < P2 satisfies D(F1) >= D(F2), hence A(F1) = B - D(F1) <= B - D(F2) = A(F2). -/
def T6_ii_topkis_mp : Prop :=
  ∀ (U : ℝ → ℝ) (D1 D2 G1 G2 P1 P2 : ℝ),
    StrictMono U →
    0 ≤ P1 → P1 < P2 →
    U D1 - P1 * G1 ≥ U D2 - P1 * G2 →
    U D2 - P2 * G2 ≥ U D1 - P2 * G1 →
    D1 ≥ D2

/-- T6(iii): Conservative KV-cache block quantum floor soundness.
    Replacing untouched prefix U with a conservative lower bound U_q <= U yields T_q = A - U_q >= A - U = T_true,
    so any fold that pays under the conservative quantum floor (gain >= K(T_q)) is guaranteed to pay under true U. -/
def T6_iii_quantum_floor : Prop :=
  ∀ (r w P D A U U_q call gain : ℝ),
    r ≤ w → 0 ≤ P → 0 ≤ U_q → U_q ≤ U → U ≤ A →
    gain ≥ rewriteK r w P D (A - U_q) call →
    gain ≥ rewriteK r w P D (A - U) call

/-- T7(i): Active-burst competing-risks EOQ sign theorem.
    When an active warm cache suffers spontaneous per-request eviction rate q0 in (0, 1), effective holding rent
    is r_eff = r + q0 * (w - r) > r. Consequently the optimal EOQ fold threshold strictly decreases:
    sqrt(2 * g * (w - r) * T / r_eff) < sqrt(2 * g * (w - r) * T / r), proving the optimal policy folds EARLIER. -/
def T7_i_competing_risks_sign : Prop :=
  ∀ (r w g T q0 : ℝ),
    0 < r → r < w → 0 < g → 0 < T → 0 < q0 → q0 < 1 →
      Real.sqrt (2 * g * (w - r) * T / (r + q0 * (w - r))) <
      Real.sqrt (2 * g * (w - r) * T / r)

/-- Catoni odd logarithmic influence function psi(u) = sign(u) * ln(1 + |u| + u^2 / 2). -/
noncomputable def catoniPsi (u : ℝ) : ℝ :=
  if 0 ≤ u then Real.log (1 + u + u ^ 2 / 2)
  else -Real.log (1 + (-u) + (-u) ^ 2 / 2)

/-- T7(ii): Catoni influence regularity and boundedness: psi(0) = 0, odd symmetry psi(-u) = -psi(u),
    and bounded influence |psi(u)| <= |u| for all real u (using the elementary bound ln(1 + t + t^2/2) <= t for t >= 0). -/
def T7_ii_catoni_influence : Prop :=
  catoniPsi 0 = 0 ∧
  (∀ u : ℝ, catoniPsi (-u) = -catoniPsi u) ∧
  (∀ u : ℝ, |catoniPsi u| ≤ |u|)

end PiZip
