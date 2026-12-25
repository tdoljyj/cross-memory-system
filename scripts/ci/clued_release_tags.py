# Whimwren 改名 B4（PR-2）：旧路径转发。main 上的可信入口（合入前的 ci-required-selection.mjs）还按旧名跑这个文件，
# 所以本 PR 留一个转发，原样跑新文件。本 PR 合入、main 的入口只认新名后，下一轮改名把它删掉。
import os
import runpy
import sys

_NEW = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'whimwren_release_tags.py')
sys.argv[0] = _NEW
runpy.run_path(_NEW, run_name='__main__')
