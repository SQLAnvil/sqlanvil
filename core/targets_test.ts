import { expect } from "chai";

import { resolvableAsActionConfigTarget } from "sa/core/targets";
import { suite, test } from "sa/testing";

suite("targets", () => {
  test("resolvableAsActionConfigTarget splits dotted strings into project, dataset and name", () => {
    expect(resolvableAsActionConfigTarget("t")).to.deep.equal({
      name: "t",
      dataset: undefined,
      project: undefined,
    });
    expect(resolvableAsActionConfigTarget("p.d.t")).to.deep.equal({
      name: "t",
      dataset: "d",
      project: "p",
    });
  });

  test("resolvableAsActionConfigTarget rejects 4-part dotted strings", () => {
    expect(() => resolvableAsActionConfigTarget("p.c.n.t")).to.throw(
      "Invalid dependency. Accepted inputs include",
    );
    expect(() => resolvableAsActionConfigTarget("example.com:proj.d.t")).to.throw(
      "Invalid dependency. Accepted inputs include",
    );
  });

  test("resolvableAsActionConfigTarget passes target objects through", () => {
    const target = { name: "t", dataset: "d" };
    expect(resolvableAsActionConfigTarget(target)).to.equal(target);
  });
});
