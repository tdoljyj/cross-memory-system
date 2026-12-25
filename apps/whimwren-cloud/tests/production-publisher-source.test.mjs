// Run the exact publisher Source/Role and historical admission regressions
// through the established quality unit entry, before any consumer installation.
import '../../../scripts/ci/whimwren-production-publisher-source.test.mjs';
import '../../../scripts/ci/whimwren-publisher-qualification-source.test.mjs';
import '../../../scripts/ci/merge-admission-source-producer.test.mjs';
