import contextlib, gc, io, os, runpy, sys, tempfile, unittest, warnings

PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'docs', 'qa', 'make_corpus.py')


class TestNoUnclosedFiles(unittest.TestCase):
    def test_writes_close_their_files(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, 'corpus')
            old_argv = sys.argv
            sys.argv = ['make_corpus.py', out]
            try:
                with warnings.catch_warnings(record=True) as rec:
                    warnings.simplefilter('always')
                    with contextlib.redirect_stdout(io.StringIO()):
                        runpy.run_path(PATH, run_name='__main__')
                    gc.collect()
            finally:
                sys.argv = old_argv
            leaks = [str(r.message) for r in rec if issubclass(r.category, ResourceWarning)]
            self.assertEqual(leaks, [], 'unclosed files: %r' % leaks)
            self.assertTrue(os.path.exists(os.path.join(out, 'empty.md')))


if __name__ == '__main__':
    unittest.main()
