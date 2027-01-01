#!/bin/sh
set -e
[ "$(node fizzbuzz.js 5)" = "1
2
Fizz
4
Buzz" ] && [ "$(node fizzbuzz.js 15 | tail -1)" = "FizzBuzz" ]
