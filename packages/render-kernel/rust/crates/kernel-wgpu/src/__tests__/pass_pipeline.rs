use super::bind_pipeline;

#[test]
fn only_consecutive_equal_physical_handles_share_a_binding() {
    let mut issued = Vec::new();
    let mut last = None;
    let (base, split, fullscreen) = (1, 2, 3);
    let base_alias = base;
    let stream = [
        &base,
        &base_alias,
        &split,
        &split,
        &base,
        &fullscreen,
        &base,
        &base,
    ];
    for next in stream {
        bind_pipeline(&mut last, next, |p| issued.push(*p));
        assert_eq!(last.as_ref(), Some(next));
    }
    assert_eq!(issued, [base, split, base, fullscreen, base]);
}

#[test]
fn compute_direct_and_indirect_share_only_within_one_pass() {
    let mut calls = Vec::new();
    for pass in 0..2 {
        let mut last = None;
        for (pipeline, indirect) in &[(7, false), (7, true), (9, true), (7, true)] {
            bind_pipeline(&mut last, pipeline, |p| calls.push((pass, *p)));
            assert_eq!(last.as_ref(), Some(pipeline), "indirect={indirect}");
        }
    }
    assert_eq!(calls, [(0, 7), (0, 9), (0, 7), (1, 7), (1, 9), (1, 7)]);
}
