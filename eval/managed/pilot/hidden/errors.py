import pytest
from _pytest.runner import SetupState, TEST_OUTCOME

class Fake:
    def __repr__(self):return 'fake'
def test_failed():
    state=SetupState()
    done=[]
    state.stack[Fake()]=([lambda:done.append(1),lambda:pytest.fail("second"),lambda:pytest.fail("third")],None)
    with pytest.raises(BaseExceptionGroup) as e:
        state.teardown_exact(None)
    assert list(map(str,e.value.exceptions))==['second','third']
    assert not state.stack
    assert done==[1]
def test_interrupt():
    state=SetupState()
    def stop():raise KeyboardInterrupt()
    state.stack[Fake()]=([stop],None)
    with pytest.raises(KeyboardInterrupt):state.teardown_exact(None)
