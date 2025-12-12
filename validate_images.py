#!/usr/bin/env python3
"""
Image URL Validator for Image Challenge Game

This script checks if image URLs in a trivia items JSON file are accessible.
It can generate reports of broken images and optionally fix them by setting to null.
It can also preprocess files to add missing image fields.

Uses only Python standard library (no external dependencies).

Usage:
    python validate_images.py input.json                      # Check and print report
    python validate_images.py input.json --output report.json # Save detailed report
    python validate_images.py input.json --fix                # Set broken URLs to null
    python validate_images.py input.json --fix --output fixed.json  # Fix and save to new file
    python validate_images.py input.json --preprocess         # Add missing image fields
"""

import argparse
import json
import sys
import ssl
import socket
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError


# Configuration
TIMEOUT = 10  # seconds
MAX_WORKERS = 10  # concurrent requests
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"


def is_valid_url(url):
    """Check if string is a valid URL."""
    if not url or not isinstance(url, str):
        return False
    try:
        result = urlparse(url)
        return all([result.scheme in ('http', 'https'), result.netloc])
    except Exception:
        return False


def check_url(url):
    """
    Check if a URL is accessible.

    Returns:
        dict: {
            'url': str,
            'valid': bool,
            'status_code': int or None,
            'error': str or None
        }
    """
    if not is_valid_url(url):
        return {
            'url': url,
            'valid': False,
            'status_code': None,
            'error': 'Invalid URL format'
        }

    # Create SSL context that doesn't verify certificates (some wikimedia URLs have issues)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE

    try:
        req = Request(url, method='HEAD')
        req.add_header('User-Agent', USER_AGENT)

        response = urlopen(req, timeout=TIMEOUT, context=ctx)
        status = response.getcode()

        return {
            'url': url,
            'valid': status == 200,
            'status_code': status,
            'error': None if status == 200 else f'HTTP {status}'
        }

    except HTTPError as e:
        # Some servers don't support HEAD, try GET
        if e.code == 405:
            try:
                req = Request(url, method='GET')
                req.add_header('User-Agent', USER_AGENT)
                response = urlopen(req, timeout=TIMEOUT, context=ctx)
                status = response.getcode()
                return {
                    'url': url,
                    'valid': status == 200,
                    'status_code': status,
                    'error': None if status == 200 else f'HTTP {status}'
                }
            except Exception as e2:
                return {
                    'url': url,
                    'valid': False,
                    'status_code': None,
                    'error': str(e2)
                }

        return {
            'url': url,
            'valid': False,
            'status_code': e.code,
            'error': f'HTTP {e.code}'
        }

    except socket.timeout:
        return {
            'url': url,
            'valid': False,
            'status_code': None,
            'error': 'Timeout'
        }

    except URLError as e:
        return {
            'url': url,
            'valid': False,
            'status_code': None,
            'error': f'URL Error: {e.reason}'
        }

    except Exception as e:
        return {
            'url': url,
            'valid': False,
            'status_code': None,
            'error': str(e)
        }


def validate_json(filepath):
    """
    Load JSON file and validate all image URLs.

    Returns:
        dict: {
            'category': str,
            'total_items': int,
            'total_urls': int,
            'valid_urls': int,
            'broken_urls': int,
            'missing_images': int,
            'broken': [
                {
                    'index': int,
                    'url': str,
                    'error': str,
                    'text': str
                }
            ],
            'missing': [
                {
                    'index': int,
                    'text': str
                }
            ]
        }
    """
    with open(filepath, 'r', encoding='utf-8') as f:
        data = json.load(f)

    items = data.get('items', [])
    category = data.get('category', 'Unknown')

    # Collect all URLs to check
    urls_to_check = []
    missing_images = []

    for idx, item in enumerate(items):
        url = item.get('image')
        text = item.get('text', '')[:50]

        if url and isinstance(url, str) and url.strip():
            urls_to_check.append({
                'index': idx,
                'url': url,
                'text': text
            })
        else:
            missing_images.append({
                'index': idx,
                'text': text
            })

    # Check URLs concurrently
    results = {
        'category': category,
        'total_items': len(items),
        'total_urls': len(urls_to_check),
        'valid_urls': 0,
        'broken_urls': 0,
        'missing_images': len(missing_images),
        'broken': [],
        'missing': missing_images
    }

    if not urls_to_check:
        return results

    print(f"Checking {len(urls_to_check)} URLs...", file=sys.stderr)

    checked = 0
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        future_to_info = {
            executor.submit(check_url, info['url']): info
            for info in urls_to_check
        }

        for future in as_completed(future_to_info):
            info = future_to_info[future]
            result = future.result()
            checked += 1

            if checked % 20 == 0:
                print(f"Progress: {checked}/{len(urls_to_check)} URLs checked...", file=sys.stderr)

            if result['valid']:
                results['valid_urls'] += 1
            else:
                results['broken_urls'] += 1
                results['broken'].append({
                    'index': info['index'],
                    'url': info['url'],
                    'error': result['error'],
                    'text': info['text']
                })

    # Sort broken by index for easier reading
    results['broken'].sort(key=lambda x: x['index'])

    return results


def generate_report(results):
    """Generate a human-readable report."""
    lines = [
        "=" * 60,
        "IMAGE VALIDATION REPORT",
        "=" * 60,
        f"Category: {results['category']}",
        f"Total items: {results['total_items']}",
        f"Total image URLs: {results['total_urls']}",
        f"Valid URLs: {results['valid_urls']}",
        f"Broken URLs: {results['broken_urls']}",
        f"Missing images: {results['missing_images']}",
        "=" * 60,
    ]

    if results['broken']:
        lines.append("\nBROKEN IMAGES:")
        lines.append("-" * 60)

        for item in results['broken']:
            lines.append(f"\nItem #{item['index']}:")
            lines.append(f"  Text: {item['text']}...")
            lines.append(f"  URL: {item['url']}")
            lines.append(f"  Error: {item['error']}")

    if results['missing']:
        lines.append("\nMISSING IMAGES:")
        lines.append("-" * 60)

        for item in results['missing']:
            lines.append(f"\nItem #{item['index']}:")
            lines.append(f"  Text: {item['text']}...")
            lines.append(f"  Image: null or empty")

    if not results['broken'] and not results['missing']:
        lines.append("\nAll image URLs are valid!")

    return "\n".join(lines)


def fix_broken_images(filepath, broken_items, output_path=None):
    """Set broken image URLs to null and save."""
    with open(filepath, 'r', encoding='utf-8') as f:
        data = json.load(f)

    for item in broken_items:
        idx = item['index']
        data['items'][idx]['image'] = None

    output = output_path or filepath
    with open(output, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    print(f"Fixed {len(broken_items)} broken URLs. Saved to: {output}", file=sys.stderr)


def preprocess_json(filepath, output_path=None):
    """
    Add missing image and difficulty fields to items.

    Args:
        filepath: Path to input JSON file
        output_path: Optional output path. If not provided, adds '_preprocessed' suffix.

    Returns:
        tuple: (output_filepath, num_modified_items, was_modified)
    """
    with open(filepath, 'r', encoding='utf-8') as f:
        data = json.load(f)

    # Ensure category exists
    if 'category' not in data:
        data['category'] = 'Unknown'

    # Handle both old format (questions) and new format (items)
    if 'questions' in data and 'items' not in data:
        # Convert old format to new format
        data['items'] = []
        for q in data['questions']:
            item = {
                'text': q.get('question_text') or q.get('answer_text') or q.get('text', ''),
                'image': q.get('question_image') or q.get('answer_image') or q.get('image'),
                'difficulty': 2  # Default to medium
            }
            data['items'].append(item)
        del data['questions']
        modified_count = len(data['items'])
    else:
        items = data.get('items', [])
        modified_count = 0

        for item in items:
            modified = False
            if 'image' not in item:
                item['image'] = None
                modified = True
            if 'difficulty' not in item:
                item['difficulty'] = 2  # Default to medium
                modified = True
            if 'text' not in item:
                item['text'] = ''
                modified = True
            if modified:
                modified_count += 1

    if modified_count > 0:
        # Determine output path
        if output_path:
            out = output_path
        else:
            # Add _preprocessed suffix before .json extension
            if filepath.endswith('.json'):
                out = filepath[:-5] + '_preprocessed.json'
            else:
                out = filepath + '_preprocessed.json'

        with open(out, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)

        print(f"Preprocessed {modified_count} items (added missing fields).", file=sys.stderr)
        print(f"Saved to: {out}", file=sys.stderr)
        return out, modified_count, True
    else:
        print("All items already have required fields. No preprocessing needed.", file=sys.stderr)
        return filepath, 0, False


def main():
    parser = argparse.ArgumentParser(
        description='Validate image URLs in trivia items JSON'
    )
    parser.add_argument('input', help='Input JSON file path')
    parser.add_argument('--output', '-o', help='Output file path for report or fixed JSON')
    parser.add_argument('--fix', action='store_true', help='Set broken URLs to null')
    parser.add_argument('--json-report', action='store_true', help='Output report as JSON')
    parser.add_argument('--preprocess', action='store_true',
                        help='Add missing image and difficulty fields')

    args = parser.parse_args()

    # Validate input file exists
    try:
        with open(args.input, 'r', encoding='utf-8') as f:
            json.load(f)  # Just test if valid JSON
    except FileNotFoundError:
        print(f"Error: File not found: {args.input}", file=sys.stderr)
        sys.exit(1)
    except json.JSONDecodeError as e:
        print(f"Error: Invalid JSON: {e}", file=sys.stderr)
        sys.exit(1)

    # Handle preprocessing if requested
    if args.preprocess:
        output_path, modified_count, was_modified = preprocess_json(args.input, args.output)
        if was_modified:
            print(f"\nPreprocessing complete. {modified_count} items updated.")
            print(f"Output file: {output_path}")
        else:
            print("\nNo preprocessing needed - all items already have required fields.")
        sys.exit(0)

    # Run validation
    results = validate_json(args.input)

    # Generate and output report
    if args.json_report:
        report = json.dumps(results, ensure_ascii=False, indent=2)
    else:
        report = generate_report(results)

    print(report)

    # Save report if output specified and not fixing
    if args.output and not args.fix:
        with open(args.output, 'w', encoding='utf-8') as f:
            if args.json_report:
                f.write(report)
            else:
                json.dump(results, f, ensure_ascii=False, indent=2)
        print(f"\nReport saved to: {args.output}", file=sys.stderr)

    # Fix broken URLs if requested
    if args.fix and results['broken']:
        fix_broken_images(args.input, results['broken'], args.output)

    # Exit code: 0 if all valid, 1 if broken or missing found
    has_issues = results['broken_urls'] > 0 or results['missing_images'] > 0
    sys.exit(0 if not has_issues else 1)


if __name__ == '__main__':
    main()
